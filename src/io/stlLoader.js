import * as THREE from 'three';
import { DEFAULT_FILAMENT_PALETTE, applyTriangleFilamentColors } from './paintColor.js';

/**
 * Parses an ArrayBuffer containing either a binary or ASCII `.stl` file
 * into a non-indexed Float32Array of triangle vertex positions.
 */
export function parseStlPositions(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength < 84) {
    return parseAsciiStl(bytes);
  }

  const view = new DataView(buffer);
  const triCount = view.getUint32(80, true);
  const expectedBinarySize = 84 + triCount * 50;

  // Binary check: exact byte length match and header doesn't start with ASCII solid that parses cleanly
  const headerText = new TextDecoder('ascii').decode(bytes.subarray(0, 80)).trimStart();
  const looksAscii = headerText.startsWith('solid') && expectedBinarySize !== bytes.byteLength;

  if (!looksAscii && expectedBinarySize <= bytes.byteLength && triCount > 0) {
    const positions = new Float32Array(triCount * 9);
    let offset = 84;
    for (let i = 0; i < triCount; i++) {
      // Skip 12-byte normal vector, read 3 vertices (9 floats)
      const vBase = offset + 12;
      const out = i * 9;
      positions[out] = view.getFloat32(vBase, true);
      positions[out + 1] = view.getFloat32(vBase + 4, true);
      positions[out + 2] = view.getFloat32(vBase + 8, true);
      positions[out + 3] = view.getFloat32(vBase + 12, true);
      positions[out + 4] = view.getFloat32(vBase + 16, true);
      positions[out + 5] = view.getFloat32(vBase + 20, true);
      positions[out + 6] = view.getFloat32(vBase + 24, true);
      positions[out + 7] = view.getFloat32(vBase + 28, true);
      positions[out + 8] = view.getFloat32(vBase + 32, true);
      offset += 50;
    }
    return positions;
  }

  return parseAsciiStl(bytes);
}

function parseAsciiStl(bytes) {
  const text = new TextDecoder('utf-8').decode(bytes);
  const vertexRegex = /vertex\s+([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)/g;
  const coords = [];
  let match;
  while ((match = vertexRegex.exec(text)) !== null) {
    coords.push(parseFloat(match[1]), parseFloat(match[2]), parseFloat(match[3]));
  }
  const usable = Math.floor(coords.length / 9) * 9;
  return new Float32Array(coords.slice(0, usable));
}

/**
 * Builds triangle-to-triangle adjacency over shared vertices (quantized to 1e-4 mm)
 * and computes unit face normals per triangle.
 */
export function buildTriangleAdjacency(positions) {
  const triCount = Math.floor(positions.length / 9);
  const vertToTris = new Map();
  const faceNormals = new Float32Array(triCount * 3);

  const quantize = (x, y, z) =>
    `${Math.round(x * 1e4)}_${Math.round(y * 1e4)}_${Math.round(z * 1e4)}`;

  for (let t = 0; t < triCount; t++) {
    const b = t * 9;
    const ax = positions[b], ay = positions[b + 1], az = positions[b + 2];
    const bx = positions[b + 3], by = positions[b + 4], bz = positions[b + 5];
    const cx = positions[b + 6], cy = positions[b + 7], cz = positions[b + 8];

    // Face normal = (B - A) x (C - A)
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    faceNormals[t * 3] = nx / len;
    faceNormals[t * 3 + 1] = ny / len;
    faceNormals[t * 3 + 2] = nz / len;

    const keys = [quantize(ax, ay, az), quantize(bx, by, bz), quantize(cx, cy, cz)];
    for (const k of keys) {
      let list = vertToTris.get(k);
      if (!list) {
        list = [];
        vertToTris.set(k, list);
      }
      list.push(t);
    }
  }

  // Adjacency lists (neighbors sharing at least one vertex; edge-sharing is a subset)
  const neighbors = Array.from({ length: triCount }, () => []);
  const edgeMap = new Map();

  const vKeys = new Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    const b = t * 9;
    vKeys[t * 3] = quantize(positions[b], positions[b + 1], positions[b + 2]);
    vKeys[t * 3 + 1] = quantize(positions[b + 3], positions[b + 4], positions[b + 5]);
    vKeys[t * 3 + 2] = quantize(positions[b + 6], positions[b + 7], positions[b + 8]);

    for (let e = 0; e < 3; e++) {
      const k1 = vKeys[t * 3 + e];
      const k2 = vKeys[t * 3 + ((e + 1) % 3)];
      const edgeKey = k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`;
      const existing = edgeMap.get(edgeKey);
      if (existing !== undefined && existing !== t) {
        neighbors[t].push(existing);
        neighbors[existing].push(t);
      } else {
        edgeMap.set(edgeKey, t);
      }
    }
  }

  // Fall back to vertex-sharing for non-manifold shells where edgeMap missed
  for (const list of vertToTris.values()) {
    if (list.length <= 1 || list.length > 24) continue;
    for (let i = 0; i < list.length; i++) {
      const ti = list[i];
      if (neighbors[ti].length === 0) {
        for (let j = 0; j < list.length; j++) {
          if (i !== j) neighbors[ti].push(list[j]);
        }
      }
    }
  }

  return { triCount, neighbors, faceNormals, vertToTris };
}

/**
 * Connected-components shell auto-split over shared vertices.
 * Assigns distinct 1-based filament IDs to each disconnected mesh shell.
 *
 * @returns {{ shellCount: number, triangleFilamentIds: Uint16Array }}
 */
export function splitDisjointShells(mesh, palette = DEFAULT_FILAMENT_PALETTE) {
  const pos = mesh.geometry.attributes.position.array;
  const triCount = Math.floor(pos.length / 9);
  const { vertToTris, neighbors } = buildTriangleAdjacency(pos);

  // Build vertex-connected adjacency for true shell detection
  const visited = new Uint8Array(triCount);
  const triangleFilamentIds = new Uint16Array(triCount);
  let shellCount = 0;

  const quantize = (x, y, z) =>
    `${Math.round(x * 1e4)}_${Math.round(y * 1e4)}_${Math.round(z * 1e4)}`;

  for (let start = 0; start < triCount; start++) {
    if (visited[start]) continue;
    shellCount++;
    const slot = ((shellCount - 1) % palette.length) + 1;

    const queue = [start];
    visited[start] = 1;
    let head = 0;

    while (head < queue.length) {
      const t = queue[head++];
      triangleFilamentIds[t] = slot;

      // Visit edge neighbors
      for (const nb of neighbors[t]) {
        if (!visited[nb]) {
          visited[nb] = 1;
          queue.push(nb);
        }
      }

      // Visit vertex-sharing neighbors so pinched shells stay together
      const b = t * 9;
      for (let v = 0; v < 3; v++) {
        const k = quantize(pos[b + v * 3], pos[b + v * 3 + 1], pos[b + v * 3 + 2]);
        const shared = vertToTris.get(k);
        if (shared) {
          for (const nb of shared) {
            if (!visited[nb]) {
              visited[nb] = 1;
              queue.push(nb);
            }
          }
        }
      }
    }
  }

  mesh.userData.triangleFilamentIds = triangleFilamentIds;

  // Record stable per-shell part IDs so shells stay distinct even if given the same filament color
  const trianglePartIds = new Uint16Array(triCount);
  const partsMap = new Map();
  // Map visited components cleanly by running a quick pass or reusing shell assignment:
  // Re-run shell index mapping using component assignment above
  visited.fill(0);
  let pIdx = 0;
  for (let start = 0; start < triCount; start++) {
    if (visited[start]) continue;
    pIdx++;
    const queue = [start];
    visited[start] = 1;
    let head = 0;
    while (head < queue.length) {
      const t = queue[head++];
      trianglePartIds[t] = pIdx;
      for (const nb of neighbors[t]) {
        if (!visited[nb]) {
          visited[nb] = 1;
          queue.push(nb);
        }
      }
      const b = t * 9;
      for (let v = 0; v < 3; v++) {
        const k = quantize(pos[b + v * 3], pos[b + v * 3 + 1], pos[b + v * 3 + 2]);
        const shared = vertToTris.get(k);
        if (shared) {
          for (const nb of shared) {
            if (!visited[nb]) {
              visited[nb] = 1;
              queue.push(nb);
            }
          }
        }
      }
    }
    const slot = triangleFilamentIds[start] || 1;
    partsMap.set(pIdx, {
      id: pIdx,
      name: `Shell ${pIdx}`,
      slot,
      triCount: queue.length,
    });
  }

  mesh.userData.trianglePartIds = trianglePartIds;
  mesh.userData.parts = Array.from(partsMap.values());
  mesh.userData.nextPartId = pIdx + 1;
  mesh.userData.paintDirty = true;

  applyTriangleFilamentColors(mesh.geometry, triangleFilamentIds, palette);

  return { shellCount, triangleFilamentIds };
}

/**
 * Ensures `mesh.userData.parts` and `mesh.userData.trianglePartIds` exist,
 * partitioning the mesh into stable connected same-filament regions so
 * changing a part's color never merges it with another part.
 */
export function ensureMeshParts(mesh) {
  const pos = mesh.geometry?.attributes?.position?.array;
  if (!pos) return [];
  const triCount = Math.floor(pos.length / 9);

  if (
    mesh.userData.trianglePartIds instanceof Uint16Array &&
    mesh.userData.trianglePartIds.length === triCount &&
    Array.isArray(mesh.userData.parts) &&
    mesh.userData.parts.length > 0
  ) {
    return mesh.userData.parts;
  }

  if (!mesh.userData.adjacencyCache) {
    mesh.userData.adjacencyCache = buildTriangleAdjacency(pos);
  }
  const { neighbors } = mesh.userData.adjacencyCache;
  const slots =
    mesh.userData.triangleFilamentIds || new Uint16Array(triCount).fill(1);
  mesh.userData.triangleFilamentIds = slots;

  const trianglePartIds = new Uint16Array(triCount);
  const visited = new Uint8Array(triCount);
  const parts = [];
  let partIdx = 0;

  for (let start = 0; start < triCount; start++) {
    if (visited[start]) continue;
    partIdx++;
    const regionSlot = slots[start] || 1;
    const queue = [start];
    visited[start] = 1;
    let head = 0;

    while (head < queue.length) {
      const t = queue[head++];
      trianglePartIds[t] = partIdx;
      for (const nb of neighbors[t]) {
        if (!visited[nb] && (slots[nb] || 1) === regionSlot) {
          visited[nb] = 1;
          queue.push(nb);
        }
      }
    }

    parts.push({
      id: partIdx,
      name: `Part ${partIdx}`,
      slot: regionSlot,
      triCount: queue.length,
    });
  }

  mesh.userData.trianglePartIds = trianglePartIds;
  mesh.userData.parts = parts;
  mesh.userData.nextPartId = partIdx + 1;
  return parts;
}

function syncPartsTriCounts(mesh, newlyAddedPart = null) {
  const partIds = mesh.userData.trianglePartIds;
  const slots = mesh.userData.triangleFilamentIds;
  const counts = new Map();
  const sampleSlot = new Map();

  for (let t = 0; t < partIds.length; t++) {
    const pid = partIds[t];
    counts.set(pid, (counts.get(pid) || 0) + 1);
    if (!sampleSlot.has(pid)) sampleSlot.set(pid, slots[t] || 1);
  }

  const updated = [];
  for (const p of mesh.userData.parts || []) {
    const c = counts.get(p.id) || 0;
    if (c > 0) {
      updated.push({ ...p, triCount: c, slot: sampleSlot.get(p.id) || p.slot });
    }
  }
  if (newlyAddedPart && (counts.get(newlyAddedPart.id) || 0) > 0) {
    updated.push({
      ...newlyAddedPart,
      triCount: counts.get(newlyAddedPart.id),
    });
  }
  mesh.userData.parts = updated;
}

/**
 * Flood-fill bucket paint across adjacent triangles whose face normals differ
 * by less than `angleThresholdDeg` (default 15 degrees).
 *
 * @returns {number} Number of painted triangles
 */
export function floodFillPaintByAngle(
  mesh,
  startFaceIndex,
  targetSlot,
  palette = DEFAULT_FILAMENT_PALETTE,
  angleThresholdDeg = 15
) {
  const pos = mesh.geometry.attributes.position.array;
  const triCount = Math.floor(pos.length / 9);
  if (startFaceIndex < 0 || startFaceIndex >= triCount) return 0;

  if (!mesh.userData.adjacencyCache) {
    mesh.userData.adjacencyCache = buildTriangleAdjacency(pos);
  }
  const { neighbors, faceNormals } = mesh.userData.adjacencyCache;

  const cosThreshold = Math.cos(THREE.MathUtils.degToRad(angleThresholdDeg));
  const visited = new Uint8Array(triCount);
  const slots =
    mesh.userData.triangleFilamentIds || new Uint16Array(triCount).fill(1);

  const queue = [startFaceIndex];
  visited[startFaceIndex] = 1;
  let head = 0;
  let painted = 0;

  const paintedTris = [];
  while (head < queue.length) {
    const t = queue[head++];
    slots[t] = targetSlot;
    paintedTris.push(t);
    painted++;

    const nx = faceNormals[t * 3];
    const ny = faceNormals[t * 3 + 1];
    const nz = faceNormals[t * 3 + 2];

    for (const nb of neighbors[t]) {
      if (visited[nb]) continue;
      const dot =
        nx * faceNormals[nb * 3] +
        ny * faceNormals[nb * 3 + 1] +
        nz * faceNormals[nb * 3 + 2];
      if (dot >= cosThreshold) {
        visited[nb] = 1;
        queue.push(nb);
      }
    }
  }

  mesh.userData.triangleFilamentIds = slots;
  ensureMeshParts(mesh);

  // Check if painted triangles exactly match a single existing part; if not, split into a new stable part
  const partIds = mesh.userData.trianglePartIds;
  const touchedParts = new Set();
  for (const t of paintedTris) touchedParts.add(partIds[t]);

  let matchesWholeSinglePart = false;
  if (touchedParts.size === 1) {
    const singleId = touchedParts.values().next().value;
    const existing = mesh.userData.parts.find((p) => p.id === singleId);
    if (existing && existing.triCount === paintedTris.length) {
      existing.slot = targetSlot;
      matchesWholeSinglePart = true;
    }
  }

  let newPart = null;
  if (!matchesWholeSinglePart && paintedTris.length > 0) {
    const newId = mesh.userData.nextPartId || (mesh.userData.parts.length + 1);
    mesh.userData.nextPartId = newId + 1;
    for (const t of paintedTris) {
      partIds[t] = newId;
    }
    newPart = {
      id: newId,
      name: `Part ${newId}`,
      slot: targetSlot,
      triCount: paintedTris.length,
    };
  }
  syncPartsTriCounts(mesh, newPart);

  mesh.userData.paintDirty = true;
  applyTriangleFilamentColors(mesh.geometry, slots, palette);
  return painted;
}

/**
 * Flood-fill paints the clicked part/region into `targetSlot` while keeping
 * its stable part identity separate from neighboring parts.
 */
export function floodFillPaintBySlot(
  mesh,
  startFaceIndex,
  targetSlot,
  palette = DEFAULT_FILAMENT_PALETTE
) {
  const pos = mesh.geometry.attributes.position.array;
  const triCount = Math.floor(pos.length / 9);
  if (startFaceIndex < 0 || startFaceIndex >= triCount) return 0;

  ensureMeshParts(mesh);
  const partIds = mesh.userData.trianglePartIds;
  const targetPartId = partIds[startFaceIndex];
  const slots =
    mesh.userData.triangleFilamentIds || new Uint16Array(triCount).fill(1);

  let painted = 0;
  for (let t = 0; t < triCount; t++) {
    if (partIds[t] === targetPartId) {
      slots[t] = targetSlot;
      painted++;
    }
  }

  const partEntry = mesh.userData.parts.find((p) => p.id === targetPartId);
  if (partEntry) partEntry.slot = targetSlot;

  mesh.userData.triangleFilamentIds = slots;
  mesh.userData.paintDirty = true;
  applyTriangleFilamentColors(mesh.geometry, slots, palette);
  return painted;
}

/**
 * Reassigns all triangles belonging to stable `partId` to `toSlot`
 * without merging that part with any other part sharing the same color.
 */
export function assignPartSlot(
  mesh,
  partId,
  toSlot,
  palette = DEFAULT_FILAMENT_PALETTE
) {
  const pos = mesh.geometry?.attributes?.position;
  if (!pos) return 0;
  ensureMeshParts(mesh);

  const triCount = Math.floor(pos.count / 3);
  const partIds = mesh.userData.trianglePartIds;
  const slots =
    mesh.userData.triangleFilamentIds || new Uint16Array(triCount).fill(1);

  let changed = 0;
  for (let t = 0; t < triCount; t++) {
    if (partIds[t] === partId) {
      if (slots[t] !== toSlot) {
        slots[t] = toSlot;
        changed++;
      }
    }
  }

  const partEntry = (mesh.userData.parts || []).find((p) => p.id === partId);
  if (partEntry) partEntry.slot = toSlot;

  if (changed > 0) {
    mesh.userData.triangleFilamentIds = slots;
    mesh.userData.paintDirty = true;
    applyTriangleFilamentColors(mesh.geometry, slots, palette);
  }
  return changed;
}

/**
 * Reassigns all triangles on `mesh` matching `fromSlot` (or all triangles if
 * `fromSlot == null`) to `toSlot`.
 */
export function reassignMeshSlot(
  mesh,
  fromSlot,
  toSlot,
  palette = DEFAULT_FILAMENT_PALETTE
) {
  const pos = mesh.geometry?.attributes?.position;
  if (!pos) return 0;
  ensureMeshParts(mesh);
  const triCount = Math.floor(pos.count / 3);
  const slots =
    mesh.userData.triangleFilamentIds || new Uint16Array(triCount).fill(1);

  let changed = 0;
  for (let t = 0; t < triCount; t++) {
    if (fromSlot == null || (slots[t] || 1) === fromSlot) {
      if (slots[t] !== toSlot) {
        slots[t] = toSlot;
        changed++;
      }
    }
  }

  for (const p of mesh.userData.parts || []) {
    if (fromSlot == null || p.slot === fromSlot) {
      p.slot = toSlot;
    }
  }

  if (changed > 0) {
    mesh.userData.triangleFilamentIds = slots;
    mesh.userData.paintDirty = true;
    applyTriangleFilamentColors(mesh.geometry, slots, palette);
  }
  return changed;
}

/**
 * Loads a `.stl` ArrayBuffer into a Three.js Group containing a non-indexed
 * vertex-colored mesh ready for shell splitting or bucket painting.
 */
export function loadSTL(buffer, fileName = 'model.stl', palette = DEFAULT_FILAMENT_PALETTE) {
  const positions = parseStlPositions(buffer);
  const triCount = Math.floor(positions.length / 9);
  if (triCount === 0) {
    throw new Error(`No triangles found in STL file "${fileName}".`);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.computeVertexNormals();

  // Center XY around origin and drop Z_min to 0 for ergonomic placement
  geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  const cx = (box.min.x + box.max.x) * 0.5;
  const cy = (box.min.y + box.max.y) * 0.5;
  geometry.translate(-cx, -cy, -box.min.z);

  const triangleFilamentIds = new Uint16Array(triCount).fill(1);
  applyTriangleFilamentColors(geometry, triangleFilamentIds, palette);

  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.5,
    metalness: 0.08,
  });

  const mesh = new THREE.Mesh(geometry, material);
  const baseName = fileName.replace(/\.stl$/i, '');
  mesh.name = baseName;
  mesh.userData = {
    triangleFilamentIds,
    sourceFormat: 'stl',
  };

  const group = new THREE.Group();
  group.name = baseName;
  group.userData = {
    sourceFormat: 'stl',
    sourceFileName: fileName,
  };
  group.add(mesh);

  return {
    objects: [group],
    palette: palette.slice(0, 4),
    archiveContext: null,
  };
}
