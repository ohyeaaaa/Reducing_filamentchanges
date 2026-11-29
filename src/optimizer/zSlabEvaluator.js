/**
 * Deterministic 0.2 mm Z-slab bitmask sweep-line evaluator.
 * Pure typed-array math (no DOM / Three.js runtime required) so it runs identically
 * in both the main thread (<5 ms live HUD) and `orientationWorker.js`.
 */

const OVERHANG_COS_45 = Math.cos((45 * Math.PI) / 180); // ~0.70710678
const BED_CONTACT_COS = Math.cos((12 * Math.PI) / 180); // ~0.978

/**
 * Fast 32-bit Hamming weight (popcount).
 */
export function popcount32(v) {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * Precomputes per-triangle unit normals, surface areas, and total area
 * so candidate orientation sweeps avoid recomputing cross products.
 */
export function precomputeTriangleStats(positions) {
  const triCount = Math.floor(positions.length / 9);
  const normals = new Float32Array(triCount * 3);
  const areas = new Float32Array(triCount);
  let totalArea = 0;

  for (let t = 0; t < triCount; t++) {
    const b = t * 9;
    const ax = positions[b], ay = positions[b + 1], az = positions[b + 2];
    const bx = positions[b + 3], by = positions[b + 4], bz = positions[b + 5];
    const cx = positions[b + 6], cy = positions[b + 7], cz = positions[b + 8];

    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;

    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;

    const twiceArea = Math.hypot(nx, ny, nz);
    const area = 0.5 * twiceArea;
    areas[t] = area;
    totalArea += area;

    if (twiceArea > 1e-12) {
      normals[t * 3] = nx / twiceArea;
      normals[t * 3 + 1] = ny / twiceArea;
      normals[t * 3 + 2] = nz / twiceArea;
    }
  }

  return { triCount, normals, areas, totalArea };
}

/**
 * Evaluates a candidate rotation matrix (3x3 row-major `[r00,r01,r02, r10,r11,r12, r20,r21,r22]`
 * or identity if `null`) using the 0.2 mm Z-slab bitmask sweep-line algorithm.
 *
 * @param {Float32Array} positions - Non-indexed triangle vertices (triCount * 9)
 * @param {Uint16Array} filamentIds - 1-based filament slot per triangle (triCount)
 * @param {Object|null} stats - Optional output of `precomputeTriangleStats(positions)`
 * @param {number[]|Float32Array|null} rot3x3 - Row-major 3x3 rotation matrix, or null for identity
 * @param {Object} [options]
 * @returns {Object} Evaluation metrics & optional per-layer bitmasks
 */
export function evaluateZSlabOrientation(
  positions,
  filamentIds,
  stats = null,
  rot3x3 = null,
  options = {}
) {
  const {
    layerHeight = 0.2,
    includeLayerMasks = false,
    weights = { w1: 10.0, w2: 0.4, w3: 0.15, w4: 0.08 },
    purgeGramsPerSwap = 0.35,
    towerGramsPerMm = 0.09,
  } = options;

  const computed = stats || precomputeTriangleStats(positions);
  const { triCount, normals, areas, totalArea } = computed;

  if (triCount === 0) {
    return {
      swaps: 0,
      withinLayerSwaps: 0,
      interLayerTransitions: 0,
      kLastSwap: 0,
      primeTowerHeightMm: 0,
      purgeWasteGrams: 0,
      overhangArea: 0,
      overhangPct: 0,
      bedArea: 0,
      totalArea: 0,
      layerCount: 0,
      heightMm: 0,
      cost: 0,
      layerMasks: includeLayerMasks ? new Uint32Array(0) : null,
    };
  }

  // Row 2 of rotation matrix (determines Z coordinate & Z component of normal)
  const r20 = rot3x3 ? rot3x3[6] : 0;
  const r21 = rot3x3 ? rot3x3[7] : 0;
  const r22 = rot3x3 ? rot3x3[8] : 1;

  // Pass 1: Compute rotated Z for all vertices and find [minZ, maxZ]
  const vertCount = triCount * 3;
  const rotZ = new Float32Array(vertCount);
  let minZ = Infinity;
  let maxZ = -Infinity;

  if (rot3x3) {
    for (let i = 0; i < vertCount; i++) {
      const b = i * 3;
      const z = r20 * positions[b] + r21 * positions[b + 1] + r22 * positions[b + 2];
      rotZ[i] = z;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  } else {
    for (let i = 0; i < vertCount; i++) {
      const z = positions[i * 3 + 2];
      rotZ[i] = z;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }

  const heightMm = Math.max(0, maxZ - minZ);
  const layerCount = Math.max(1, Math.ceil(heightMm / layerHeight));
  const invLayer = 1 / layerHeight;
  const layerMasks = new Uint32Array(layerCount);

  let overhangArea = 0;
  let bedArea = 0;
  const bedTol = layerHeight * 1.15;
  const overhangStartZ = layerHeight * 0.6;

  // Pass 2: Sweep triangles into 0.2mm Z-slab bitmasks + classify overhangs & bed contact
  for (let t = 0; t < triCount; t++) {
    const vb = t * 3;
    const z0 = rotZ[vb] - minZ;
    const z1 = rotZ[vb + 1] - minZ;
    const z2 = rotZ[vb + 2] - minZ;

    let tMin = z0 < z1 ? z0 : z1;
    if (z2 < tMin) tMin = z2;

    let tMax = z0 > z1 ? z0 : z1;
    if (z2 > tMax) tMax = z2;

    let kStart = Math.floor(tMin * invLayer);
    let kEnd = Math.floor(tMax * invLayer);
    if (kStart < 0) kStart = 0;
    if (kEnd >= layerCount) kEnd = layerCount - 1;
    if (kEnd < kStart) kEnd = kStart;

    const slot = filamentIds[t] || 1;
    const bit = 1 << ((slot - 1) & 31);
    for (let k = kStart; k <= kEnd; k++) {
      layerMasks[k] |= bit;
    }

    const nb = t * 3;
    const nz = rot3x3
      ? r20 * normals[nb] + r21 * normals[nb + 1] + r22 * normals[nb + 2]
      : normals[nb + 2];

    if (tMax <= bedTol && nz <= -BED_CONTACT_COS) {
      bedArea += areas[t];
    } else if (tMin > overhangStartZ && nz < -OVERHANG_COS_45) {
      overhangArea += areas[t];
    }
  }

  // Pass 3: Aggregate swaps and prime tower height (k_last_swap)
  let withinLayerSwaps = 0;
  let interLayerTransitions = 0;
  let kLastSwap = 0;
  let prevMask = 0;

  for (let k = 0; k < layerCount; k++) {
    const mask = layerMasks[k];
    if (mask === 0) continue;

    const activeCount = popcount32(mask);
    if (activeCount > 1) {
      withinLayerSwaps += activeCount - 1;
      kLastSwap = k + 1;
    }

    if (prevMask !== 0 && (mask & prevMask) === 0) {
      interLayerTransitions += 1;
      kLastSwap = k + 1;
    }
    prevMask = mask;
  }

  const swaps = withinLayerSwaps + interLayerTransitions;
  const primeTowerHeightMm = kLastSwap * layerHeight;
  const purgeWasteGrams =
    swaps > 0
      ? swaps * purgeGramsPerSwap + primeTowerHeightMm * towerGramsPerMm
      : 0;
  const overhangPct = totalArea > 1e-9 ? (overhangArea / totalArea) * 100 : 0;

  const cost =
    weights.w1 * swaps +
    weights.w2 * kLastSwap +
    weights.w3 * overhangArea -
    weights.w4 * bedArea;

  return {
    swaps,
    withinLayerSwaps,
    interLayerTransitions,
    kLastSwap,
    primeTowerHeightMm,
    purgeWasteGrams,
    overhangArea,
    overhangPct,
    bedArea,
    totalArea,
    layerCount,
    heightMm,
    cost,
    layerMasks: includeLayerMasks ? layerMasks : null,
  };
}
