/**
 * Candidate orientation generator in SO(3):
 * 1. Area-weighted face normal clustering -> top 18 flat face clusters aligned with -Z.
 * 2. 72 Fibonacci sphere sample directions aligned with -Z.
 * 3. Deduplication within ~2° without any height or build-volume filtering.
 */

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/**
 * Computes a row-major 3x3 rotation matrix that rotates unit vector `from`
 * onto target `-Z = (0, 0, -1)`.
 */
export function rotationFromNormalToMinusZ(nx, ny, nz) {
  // Normalize defensively
  const len = Math.hypot(nx, ny, nz) || 1;
  const x = nx / len;
  const y = ny / len;
  const z = nz / len;

  // Target is (0, 0, -1)
  // Dot = -z
  if (z <= -0.999999) {
    // Already aligned with -Z -> Identity
    return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }
  if (z >= 0.999999) {
    // Aligned with +Z -> 180 deg rotation around X
    return [1, 0, 0, 0, -1, 0, 0, 0, -1];
  }

  // Axis = from x (0, 0, -1) = (-y, x, 0)
  let ax = -y;
  let ay = x;
  const aLen = Math.hypot(ax, ay);
  ax /= aLen;
  ay /= aLen;

  // Rodrigues' rotation formula around unit axis (ax, ay, 0)
  const cosTheta = -z;
  const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
  const t = 1 - cosTheta;

  const r00 = cosTheta + ax * ax * t;
  const r01 = ax * ay * t;
  const r02 = ay * sinTheta;

  const r10 = ay * ax * t;
  const r11 = cosTheta + ay * ay * t;
  const r12 = -ax * sinTheta;

  const r20 = -ay * sinTheta;
  const r21 = ax * sinTheta;
  const r22 = cosTheta;

  return [r00, r01, r02, r10, r11, r12, r20, r21, r22];
}

/**
 * Generates candidate SO(3) orientations from triangle normals & areas
 * combined with Fibonacci sphere sampling.
 *
 * @param {Float32Array} normals - Unit face normals (triCount * 3)
 * @param {Float32Array} areas - Triangle areas (triCount)
 * @param {Object} [options]
 * @returns {Array<{ rot3x3: number[], source: string, areaWeight: number, normal: number[] }>}
 */
export function generateCandidateOrientations(normals, areas, options = {}) {
  const {
    maxFlatClusters = 18,
    fibonacciSamples = 72,
    clusterAngleDeg = 5,
    dedupeAngleDeg = 2.0,
  } = options;

  const triCount = areas.length;
  const clusterCos = Math.cos((clusterAngleDeg * Math.PI) / 180);
  const dedupeCos = Math.cos((dedupeAngleDeg * Math.PI) / 180);

  // 1. Greedy surface-area-weighted clustering of triangle face normals
  const clusters = []; // { nx, ny, nz, area }
  for (let t = 0; t < triCount; t++) {
    const area = areas[t];
    if (area <= 1e-10) continue;
    const nx = normals[t * 3];
    const ny = normals[t * 3 + 1];
    const nz = normals[t * 3 + 2];

    let matched = null;
    for (let c = 0; c < clusters.length; c++) {
      const cl = clusters[c];
      const dot = nx * cl.nx + ny * cl.ny + nz * cl.nz;
      if (dot >= clusterCos) {
        matched = cl;
        break;
      }
    }

    if (matched) {
      const total = matched.area + area;
      const wx = matched.nx * matched.area + nx * area;
      const wy = matched.ny * matched.area + ny * area;
      const wz = matched.nz * matched.area + nz * area;
      const wLen = Math.hypot(wx, wy, wz) || 1;
      matched.nx = wx / wLen;
      matched.ny = wy / wLen;
      matched.nz = wz / wLen;
      matched.area = total;
    } else if (clusters.length < 400) {
      clusters.push({ nx, ny, nz, area });
    }
  }

  clusters.sort((a, b) => b.area - a.area);
  const topClusters = clusters.slice(0, maxFlatClusters);

  const candidates = [];
  const acceptedNormals = [];

  function tryAddCandidate(nx, ny, nz, source, areaWeight = 0) {
    const len = Math.hypot(nx, ny, nz) || 1;
    const ux = nx / len;
    const uy = ny / len;
    const uz = nz / len;

    for (let i = 0; i < acceptedNormals.length; i++) {
      const n = acceptedNormals[i];
      if (ux * n[0] + uy * n[1] + uz * n[2] >= dedupeCos) {
        return;
      }
    }

    acceptedNormals.push([ux, uy, uz]);
    candidates.push({
      rot3x3: rotationFromNormalToMinusZ(ux, uy, uz),
      source,
      areaWeight,
      normal: [ux, uy, uz],
    });
  }

  // Always include current orientation (identity, i.e., current -Z)
  tryAddCandidate(0, 0, -1, 'current', 0);

  // Add flat-face clusters aligned to -Z
  for (const cl of topClusters) {
    tryAddCandidate(cl.nx, cl.ny, cl.nz, 'flat-face', cl.area);
  }

  // 2. Add Fibonacci sphere samples
  for (let i = 0; i < fibonacciSamples; i++) {
    const z = 1 - ((2 * i + 1) / fibonacciSamples);
    const radius = Math.sqrt(Math.max(0, 1 - z * z));
    const theta = GOLDEN_ANGLE * i;
    const x = Math.cos(theta) * radius;
    const y = Math.sin(theta) * radius;
    tryAddCandidate(x, y, z, 'fibonacci', 0);
  }

  return candidates;
}
