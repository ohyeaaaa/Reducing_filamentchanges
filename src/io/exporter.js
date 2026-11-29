import * as THREE from 'three';
import JSZip from 'jszip';
import { encodePaintColorSlot } from './paintColor.js';

const BASIS_Y_UP_TO_Z_UP = new THREE.Matrix4().set(
  1, 0, 0, 0,
  0, 0, -1, 0,
  0, 1, 0, 0,
  0, 0, 0, 1
);
const BASIS_Z_UP_TO_Y_UP = new THREE.Matrix4().copy(BASIS_Y_UP_TO_Z_UP).invert();

/**
 * Converts a Three.js Object3D's world transform into a 3MF 12-value affine matrix string:
 * "m00 m01 m02 m10 m11 m12 m20 m21 m22 tx ty tz"
 *
 * Per the 3MF Core Specification (row-vector post-multiplication `[x' y' z' 1] = [x y z 1] * M`),
 * each 3MF row corresponds to a column of column-major `THREE.Matrix4.elements`.
 */
export function object3DTo3mfTransform(object3D, options = {}) {
  const {
    convertYUpToZUp = false,
    groundToBed = true,
    precision = 6,
  } = options;

  object3D.updateWorldMatrix(true, true);
  const finalMat = new THREE.Matrix4().copy(object3D.matrixWorld);

  if (convertYUpToZUp) {
    finalMat.premultiply(BASIS_Y_UP_TO_Z_UP).multiply(BASIS_Z_UP_TO_Y_UP);
  }

  let minZOffset = 0;
  if (groundToBed) {
    let globalMinZ = Infinity;
    const vertex = new THREE.Vector3();
    const localToRoot = new THREE.Matrix4();
    const rootInverse = new THREE.Matrix4().copy(object3D.matrixWorld).invert();

    object3D.traverse((child) => {
      if (!child.isMesh || !child.geometry) return;
      const pos = child.geometry.attributes.position;
      if (!pos) return;

      localToRoot.multiplyMatrices(rootInverse, child.matrixWorld);
      if (convertYUpToZUp) {
        localToRoot.premultiply(BASIS_Y_UP_TO_Z_UP).multiply(BASIS_Z_UP_TO_Y_UP);
      }
      const fullTransform = new THREE.Matrix4().multiplyMatrices(finalMat, localToRoot);

      for (let i = 0; i < pos.count; i++) {
        vertex.fromBufferAttribute(pos, i).applyMatrix4(fullTransform);
        if (vertex.z < globalMinZ) globalMinZ = vertex.z;
      }
    });

    if (Number.isFinite(globalMinZ)) {
      minZOffset = -globalMinZ;
      finalMat.elements[14] += minZOffset;
    }
  }

  const e = finalMat.elements;
  const clean = (n) => {
    const r = Number(n.toFixed(precision));
    return Object.is(r, -0) ? 0 : r;
  };

  // 3MF matrix order: [m00 m01 m02  m10 m11 m12  m20 m21 m22  tx ty tz]
  const rowMajor12 = [
    clean(e[0]), clean(e[1]), clean(e[2]),
    clean(e[4]), clean(e[5]), clean(e[6]),
    clean(e[8]), clean(e[9]), clean(e[10]),
    clean(e[12]), clean(e[13]), clean(e[14]),
  ];

  return {
    transformString: rowMajor12.join(' '),
    matrix4: finalMat,
    minZOffset,
  };
}

function normalizeZipPath(path) {
  return path.replace(/^\/+/, '').replace(/\\/g, '/');
}

function findZipEntryKey(zip, targetPath) {
  const normalized = normalizeZipPath(targetPath).toLowerCase();
  for (const key of Object.keys(zip.files)) {
    if (!zip.files[key].dir && normalizeZipPath(key).toLowerCase() === normalized) {
      return key;
    }
  }
  return null;
}

function parsePrintableArea(projectSettings) {
  const area = projectSettings?.printable_area;
  if (!Array.isArray(area) || area.length < 3) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of area) {
    if (typeof pt !== 'string') continue;
    const parts = pt.split('x').map(Number);
    if (parts.length !== 2 || parts.some(Number.isNaN)) continue;
    minX = Math.min(minX, parts[0]);
    minY = Math.min(minY, parts[1]);
    maxX = Math.max(maxX, parts[0]);
    maxY = Math.max(maxY, parts[1]);
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
  return { minX, minY, width: maxX - minX, depth: maxY - minY };
}

function format3mfMatrix12(mat, precision = 6) {
  const e = mat.elements;
  const clean = (n) => {
    const r = Number(n.toFixed(precision));
    return Object.is(r, -0) ? 0 : r;
  };
  return [
    clean(e[0]), clean(e[1]), clean(e[2]),
    clean(e[4]), clean(e[5]), clean(e[6]),
    clean(e[8]), clean(e[9]), clean(e[10]),
    clean(e[12]), clean(e[13]), clean(e[14]),
  ].join(' ');
}

function computeObjectXYBoundsWithMatrix(object3D, finalMat) {
  object3D.updateWorldMatrix(true, true);
  const rootInverse = new THREE.Matrix4().copy(object3D.matrixWorld).invert();
  const localToRoot = new THREE.Matrix4();
  const fullTransform = new THREE.Matrix4();
  const vertex = new THREE.Vector3();

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  object3D.traverse((child) => {
    if (!child.isMesh || !child.geometry) return;
    const pos = child.geometry.attributes.position;
    if (!pos) return;
    localToRoot.multiplyMatrices(rootInverse, child.matrixWorld);
    fullTransform.multiplyMatrices(finalMat, localToRoot);
    for (let i = 0; i < pos.count; i++) {
      vertex.fromBufferAttribute(pos, i).applyMatrix4(fullTransform);
      if (vertex.x < minX) minX = vertex.x;
      if (vertex.x > maxX) maxX = vertex.x;
      if (vertex.y < minY) minY = vertex.y;
      if (vertex.y > maxY) maxY = vertex.y;
    }
  });

  if (!Number.isFinite(minX)) return null;
  return { minX, minY, maxX, maxY };
}

function cleanSliceInfoXml(xmlText) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  for (const plateEl of Array.from(doc.getElementsByTagName('plate'))) {
    plateEl.parentNode?.removeChild(plateEl);
  }
  return new XMLSerializer().serializeToString(doc);
}

function synchronizeModelSettingsXml(xmlText, keptObjectIds = null, instanceIdMap = null) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  const plateAssignments = new Map();

  for (const meta of Array.from(doc.getElementsByTagName('metadata'))) {
    const key = meta.getAttribute('key');
    if (
      key === 'matrix' ||
      key === 'transform' ||
      key === 'source_offset_x' ||
      key === 'source_offset_y' ||
      key === 'source_offset_z'
    ) {
      meta.parentNode?.removeChild(meta);
    }
  }

  if (keptObjectIds) {
    for (const objEl of Array.from(doc.getElementsByTagName('object'))) {
      const oid = objEl.getAttribute('id');
      if (oid && !keptObjectIds.has(oid)) {
        objEl.parentNode?.removeChild(objEl);
      }
    }

    for (const asmEl of Array.from(doc.getElementsByTagName('assemble'))) {
      for (const ai of Array.from(asmEl.getElementsByTagName('assemble_item'))) {
        const oid = ai.getAttribute('object_id');
        if (!oid || !keptObjectIds.has(oid)) {
          ai.parentNode?.removeChild(ai);
          continue;
        }
        const instAttr = ai.getAttribute('instance_id');
        if (instanceIdMap && instAttr !== null) {
          const mapped = instanceIdMap.get(`${oid}:${instAttr}`);
          if (mapped === undefined) {
            ai.parentNode?.removeChild(ai);
          } else if (String(mapped) !== instAttr) {
            ai.setAttribute('instance_id', String(mapped));
          }
        }
      }
      if (asmEl.getElementsByTagName('assemble_item').length === 0) {
        asmEl.parentNode?.removeChild(asmEl);
      }
    }

    const keptPlates = [];
    for (const plateEl of Array.from(doc.getElementsByTagName('plate'))) {
      for (const child of Array.from(plateEl.children)) {
        if (child.tagName === 'metadata') {
          const key = child.getAttribute('key');
          if (key === 'gcode_file' || key === 'pattern_bbox_file') {
            plateEl.removeChild(child);
          }
        }
      }

      const keptInstancesInPlate = [];
      for (const mi of Array.from(plateEl.getElementsByTagName('model_instance'))) {
        let oid = null;
        let instMeta = null;
        let instVal = '0';
        for (const meta of Array.from(mi.getElementsByTagName('metadata'))) {
          const k = meta.getAttribute('key');
          if (k === 'object_id') oid = meta.getAttribute('value');
          else if (k === 'instance_id') {
            instMeta = meta;
            instVal = meta.getAttribute('value') ?? '0';
          }
        }

        if (!oid || !keptObjectIds.has(oid)) {
          mi.parentNode?.removeChild(mi);
          continue;
        }

        let mappedInst = instVal;
        if (instanceIdMap) {
          const mapped = instanceIdMap.get(`${oid}:${instVal}`);
          if (mapped === undefined) {
            mi.parentNode?.removeChild(mi);
            continue;
          }
          mappedInst = String(mapped);
          if (instMeta && mappedInst !== instVal) {
            instMeta.setAttribute('value', mappedInst);
          }
        }
        keptInstancesInPlate.push(`${oid}:${mappedInst}`);
      }

      if (keptInstancesInPlate.length === 0) {
        plateEl.parentNode?.removeChild(plateEl);
      } else {
        const plateIdx = keptPlates.length;
        keptPlates.push(plateEl);
        for (const instKey of keptInstancesInPlate) {
          plateAssignments.set(instKey, plateIdx);
        }
      }
    }

    keptPlates.forEach((plateEl, idx) => {
      for (const child of Array.from(plateEl.children)) {
        if (child.tagName === 'metadata' && child.getAttribute('key') === 'plater_id') {
          child.setAttribute('value', String(idx + 1));
        }
      }
    });
  }

  return {
    xml: new XMLSerializer().serializeToString(doc),
    plateAssignments,
  };
}

/**
 * Exports all objects on the build plate into a `.3mf` Blob.
 * Preserves existing `.3mf` archive data when loaded from a `.3mf`, or creates
 * a complete slicer-ready `.3mf` with per-triangle `paint_color` from `.stl` models.
 */
export async function exportToThreeMF(objects, palette, archiveContext = null) {
  if (archiveContext?.zip && objects.every((o) => o.userData?.sourceFormat === '3mf')) {
    const rawZipBytes = await archiveContext.zip.generateAsync({ type: 'uint8array' });
    const zip = await JSZip.loadAsync(rawZipBytes);

    const projectSettingsKey = findZipEntryKey(zip, 'Metadata/project_settings.config');
    let projectSettingsObj = null;
    if (projectSettingsKey) {
      try {
        projectSettingsObj = JSON.parse(await zip.file(projectSettingsKey).async('string'));
      } catch {
        projectSettingsObj = null;
      }
    }
    const printableArea = parsePrintableArea(projectSettingsObj);

    const modelPath = archiveContext.mainModelPath || '3D/3dmodel.model';
    const modelKey = findZipEntryKey(zip, modelPath) || modelPath;
    const modelFile = zip.file(modelKey);
    const keptObjectIds = new Set();
    const instanceIdMap = new Map();
    let removedAnyItem = false;
    let modelDoc = null;
    const keptItemRecords = [];

    if (modelFile) {
      const modelXml = await modelFile.async('string');
      modelDoc = new DOMParser().parseFromString(modelXml, 'application/xml');
      const items = Array.from(modelDoc.getElementsByTagName('item'));
      const keptItems = new Map();

      for (const obj of objects) {
        const idx = obj.userData?.buildItemIndex;
        const itemEl =
          (typeof idx === 'number' && items[idx] && !keptItems.has(items[idx]) && items[idx]) ||
          items.find(
            (el) => !keptItems.has(el) && el.getAttribute('objectid') === obj.userData?.objectId
          );

        if (itemEl) {
          keptItems.set(itemEl, obj);
        }
      }

      const oldCountByObj = new Map();
      const newCountByObj = new Map();
      for (const itemEl of items) {
        const oid = itemEl.getAttribute('objectid');
        if (!oid) continue;
        const oldInst = oldCountByObj.get(oid) || 0;
        oldCountByObj.set(oid, oldInst + 1);

        if (keptItems.has(itemEl)) {
          const newInst = newCountByObj.get(oid) || 0;
          newCountByObj.set(oid, newInst + 1);
          keptObjectIds.add(oid);
          instanceIdMap.set(`${oid}:${oldInst}`, newInst);

          const obj = keptItems.get(itemEl);
          const { matrix4 } = object3DTo3mfTransform(obj, {
            convertYUpToZUp: false,
            groundToBed: true,
          });
          keptItemRecords.push({ itemEl, obj, objectId: oid, newInstanceId: newInst, matrix4 });
        } else {
          removedAnyItem = true;
          itemEl.parentNode?.removeChild(itemEl);
        }
      }
    }

    const modelSettingsKey = findZipEntryKey(zip, 'Metadata/model_settings.config');
    let plateAssignments = new Map();
    if (modelSettingsKey) {
      const settingsXml = await zip.file(modelSettingsKey).async('string');
      const synced = synchronizeModelSettingsXml(
        settingsXml,
        modelFile ? keptObjectIds : null,
        modelFile ? instanceIdMap : null
      );
      plateAssignments = synced.plateAssignments;
      zip.file(modelSettingsKey, synced.xml);
    }

    if (modelDoc && printableArea && plateAssignments.size > 0 && keptItemRecords.length > 0) {
      const recordsByPlate = new Map();
      for (const rec of keptItemRecords) {
        const key = `${rec.objectId}:${rec.newInstanceId}`;
        const plateIdx = plateAssignments.has(key) ? plateAssignments.get(key) : 0;
        if (!recordsByPlate.has(plateIdx)) recordsByPlate.set(plateIdx, []);
        recordsByPlate.get(plateIdx).push(rec);
      }

      for (const [plateIdx, recs] of recordsByPlate.entries()) {
        const originX = printableArea.minX + plateIdx * printableArea.width * 1.2;
        const originY = printableArea.minY;
        const maxPlateX = originX + printableArea.width;
        const maxPlateY = originY + printableArea.depth;

        let gMinX = Infinity;
        let gMinY = Infinity;
        let gMaxX = -Infinity;
        let gMaxY = -Infinity;
        for (const rec of recs) {
          const b = computeObjectXYBoundsWithMatrix(rec.obj, rec.matrix4);
          if (!b) continue;
          gMinX = Math.min(gMinX, b.minX);
          gMinY = Math.min(gMinY, b.minY);
          gMaxX = Math.max(gMaxX, b.maxX);
          gMaxY = Math.max(gMaxY, b.maxY);
        }

        if (!Number.isFinite(gMinX)) continue;
        const groupW = gMaxX - gMinX;
        const groupD = gMaxY - gMinY;
        const outOfBounds =
          gMinX < originX - 0.5 ||
          gMaxX > maxPlateX + 0.5 ||
          gMinY < originY - 0.5 ||
          gMaxY > maxPlateY + 0.5;

        if (outOfBounds && groupW <= printableArea.width && groupD <= printableArea.depth) {
          const dx = originX + printableArea.width * 0.5 - (gMinX + gMaxX) * 0.5;
          const dy = originY + printableArea.depth * 0.5 - (gMinY + gMaxY) * 0.5;
          for (const rec of recs) {
            rec.matrix4.elements[12] += dx;
            rec.matrix4.elements[13] += dy;
          }
        }
      }
    }

    if (modelDoc) {
      for (const rec of keptItemRecords) {
        rec.itemEl.setAttribute('transform', format3mfMatrix12(rec.matrix4));
      }
      zip.file(modelKey, new XMLSerializer().serializeToString(modelDoc));
    }

    // Persist any repainted triangle filament assignments back into their .model XMLs
    const dirtyMeshesByPath = new Map();
    for (const rootObj of objects) {
      rootObj.traverse((child) => {
        if (!child.isMesh || !child.userData?.paintDirty || !child.userData?.modelPath) return;
        const mPath = child.userData.modelPath;
        if (!dirtyMeshesByPath.has(mPath)) dirtyMeshesByPath.set(mPath, []);
        dirtyMeshesByPath.get(mPath).push(child);
      });
    }

    for (const [mPath, meshes] of dirtyMeshesByPath.entries()) {
      const mKey = findZipEntryKey(zip, mPath);
      if (!mKey) continue;
      const mDoc = new DOMParser().parseFromString(
        await zip.file(mKey).async('string'),
        'application/xml'
      );
      const objEls = Array.from(mDoc.getElementsByTagName('object'));

      for (const mesh of meshes) {
        const objEl = objEls.find((el) => el.getAttribute('id') === mesh.userData.objectId);
        if (!objEl) continue;
        const triEls = objEl.getElementsByTagName('triangle');
        const slots = mesh.userData.triangleFilamentIds;
        const defExt = mesh.userData.defaultExtruder || 1;
        const count = Math.min(triEls.length, slots?.length || 0);
        for (let t = 0; t < count; t++) {
          const tri = triEls[t];
          tri.removeAttribute('slic3rpe:mmu_segmentation');
          const paint = encodePaintColorSlot(slots[t], defExt);
          if (paint) {
            tri.setAttribute('paint_color', paint);
          } else {
            tri.removeAttribute('paint_color');
          }
        }
      }
      zip.file(mKey, new XMLSerializer().serializeToString(mDoc));
    }

    const sliceInfoKey = findZipEntryKey(zip, 'Metadata/slice_info.config');
    if (sliceInfoKey) {
      const sliceInfoXml = await zip.file(sliceInfoKey).async('string');
      zip.file(sliceInfoKey, cleanSliceInfoXml(sliceInfoXml));
    }

    if (removedAnyItem) {
      const cutInfoKey = findZipEntryKey(zip, 'Metadata/cut_information.xml');
      if (cutInfoKey) {
        zip.remove(cutInfoKey);
      }
    }

    if (projectSettingsKey && projectSettingsObj) {
      if (
        Array.isArray(projectSettingsObj.filament_colour) &&
        projectSettingsObj.filament_colour.length > palette.length
      ) {
        projectSettingsObj.filament_colour = projectSettingsObj.filament_colour.map((c, idx) =>
          idx < palette.length ? palette[idx] : c
        );
      } else {
        projectSettingsObj.filament_colour = palette;
      }
      zip.file(projectSettingsKey, JSON.stringify(projectSettingsObj, null, 2));
    }

    return await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  }

  // Generate fresh slicer-compatible .3mf (e.g., for painted STL or mixed scene)
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />
  <Default Extension="config" ContentType="text/plain" />
</Types>`
  );

  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" />
</Relationships>`
  );

  zip.file('Metadata/project_settings.config', JSON.stringify({ filament_colour: palette }, null, 2));

  const objectXmlBlocks = [];
  const buildItemBlocks = [];
  const settingsBlocks = ['<config>'];
  let nextObjId = 1;

  for (const rootObj of objects) {
    rootObj.updateWorldMatrix(true, true);
    const { transformString } = object3DTo3mfTransform(rootObj, {
      convertYUpToZUp: false,
      groundToBed: true,
    });

    // Bake relative sub-mesh transforms into object local space so <item transform="..."> holds root pose
    const rootInv = new THREE.Matrix4().copy(rootObj.matrixWorld).invert();
    const localPositions = [];
    const localSlots = [];

    rootObj.traverse((child) => {
      if (!child.isMesh || !child.geometry) return;
      const pos = child.geometry.attributes.position;
      if (!pos) return;
      const relMat = new THREE.Matrix4().multiplyMatrices(rootInv, child.matrixWorld);
      const v = new THREE.Vector3();
      const slots = child.userData?.triangleFilamentIds;
      const triCount = Math.floor(pos.count / 3);

      for (let t = 0; t < triCount; t++) {
        for (let k = 0; k < 3; k++) {
          v.fromBufferAttribute(pos, t * 3 + k).applyMatrix4(relMat);
          localPositions.push(v.x, v.y, v.z);
        }
        localSlots.push(slots ? slots[t] : 1);
      }
    });

    if (localSlots.length === 0) continue;

    // Deduplicate vertices for compact 3MF XML
    const vertexMap = new Map();
    const uniqueVerts = [];
    const triIndices = [];

    for (let i = 0; i < localPositions.length; i += 3) {
      const x = localPositions[i];
      const y = localPositions[i + 1];
      const z = localPositions[i + 2];
      const key = `${x.toFixed(4)}_${y.toFixed(4)}_${z.toFixed(4)}`;
      let idx = vertexMap.get(key);
      if (idx === undefined) {
        idx = uniqueVerts.length;
        uniqueVerts.push([x, y, z]);
        vertexMap.set(key, idx);
      }
      triIndices.push(idx);
    }

    const vXml = uniqueVerts
      .map(([x, y, z]) => `        <vertex x="${x.toFixed(5)}" y="${y.toFixed(5)}" z="${z.toFixed(5)}" />`)
      .join('\n');

    const tXml = localSlots
      .map((slot, t) => {
        const a = triIndices[t * 3];
        const b = triIndices[t * 3 + 1];
        const c = triIndices[t * 3 + 2];
        const paint = encodePaintColorSlot(slot, 1);
        const attr = paint ? ` paint_color="${paint}"` : '';
        return `        <triangle v1="${a}" v2="${b}" v3="${c}"${attr} />`;
      })
      .join('\n');

    const objId = nextObjId++;
    const safeName = (rootObj.name || `Object ${objId}`).replace(/[<>&"]/g, '');
    objectXmlBlocks.push(
      `    <object id="${objId}" name="${safeName}" type="model">\n      <mesh>\n        <vertices>\n${vXml}\n        </vertices>\n        <triangles>\n${tXml}\n        </triangles>\n      </mesh>\n    </object>`
    );
    buildItemBlocks.push(`    <item objectid="${objId}" transform="${transformString}" />`);
    settingsBlocks.push(
      `  <object id="${objId}"><metadata key="extruder" value="1"/><metadata key="name" value="${safeName}"/></object>`
    );
  }

  settingsBlocks.push('</config>');
  zip.file('Metadata/model_settings.config', settingsBlocks.join('\n'));
  zip.file(
    '3D/3dmodel.model',
    `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
${objectXmlBlocks.join('\n')}
  </resources>
  <build>
${buildItemBlocks.join('\n')}
  </build>
</model>`
  );

  return await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

/**
 * Exports all objects on the build plate into a single binary `.stl` Blob
 * with world transforms baked and grounded flush to Z = 0.
 */
export function exportToBinarySTL(objects) {
  const triangles = [];
  let minZ = Infinity;

  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const cb = new THREE.Vector3();
  const ab = new THREE.Vector3();

  for (const rootObj of objects) {
    rootObj.updateWorldMatrix(true, true);
    rootObj.traverse((child) => {
      if (!child.isMesh || !child.geometry) return;
      const pos = child.geometry.attributes.position;
      if (!pos) return;
      const triCount = Math.floor(pos.count / 3);
      const mat = child.matrixWorld;

      for (let t = 0; t < triCount; t++) {
        vA.fromBufferAttribute(pos, t * 3).applyMatrix4(mat);
        vB.fromBufferAttribute(pos, t * 3 + 1).applyMatrix4(mat);
        vC.fromBufferAttribute(pos, t * 3 + 2).applyMatrix4(mat);
        minZ = Math.min(minZ, vA.z, vB.z, vC.z);
        triangles.push([
          vA.x, vA.y, vA.z,
          vB.x, vB.y, vB.z,
          vC.x, vC.y, vC.z,
        ]);
      }
    });
  }

  const zShift = Number.isFinite(minZ) ? -minZ : 0;
  const buffer = new ArrayBuffer(84 + triangles.length * 50);
  const view = new DataView(buffer);
  const header = 'Binary STL exported by PrintOptix';
  for (let i = 0; i < header.length; i++) {
    view.setUint8(i, header.charCodeAt(i));
  }
  view.setUint32(80, triangles.length, true);

  let offset = 84;
  for (const tri of triangles) {
    vA.set(tri[0], tri[1], tri[2] + zShift);
    vB.set(tri[3], tri[4], tri[5] + zShift);
    vC.set(tri[6], tri[7], tri[8] + zShift);

    cb.subVectors(vC, vB);
    ab.subVectors(vA, vB);
    cb.cross(ab).normalize();

    view.setFloat32(offset, cb.x, true);
    view.setFloat32(offset + 4, cb.y, true);
    view.setFloat32(offset + 8, cb.z, true);

    const pts = [vA, vB, vC];
    for (let p = 0; p < 3; p++) {
      const pOff = offset + 12 + p * 12;
      view.setFloat32(pOff, pts[p].x, true);
      view.setFloat32(pOff + 4, pts[p].y, true);
      view.setFloat32(pOff + 8, pts[p].z, true);
    }
    view.setUint16(offset + 48, 0, true);
    offset += 50;
  }

  return new Blob([buffer], { type: 'application/octet-stream' });
}
