import * as THREE from 'three';

/**
 * Basis transformation matrix converting Three.js Y-up coordinates (x, y, z)
 * to 3MF Z-up coordinates (x, -z, y).
 */
const BASIS_Y_UP_TO_Z_UP = new THREE.Matrix4().set(
  1,  0,  0, 0,
  0,  0, -1, 0,
  0,  1,  0, 0,
  0,  0,  0, 1
);

const BASIS_Z_UP_TO_Y_UP = new THREE.Matrix4().copy(BASIS_Y_UP_TO_Z_UP).invert();

/**
 * Converts a Three.js Object3D's world transform into a 3MF 12-value row-major affine matrix
 * string ("m00 m01 m02 m10 m11 m12 m20 m21 m22 tx ty tz"), grounded flush at Z = 0.
 *
 * @param {THREE.Object3D} object3D - The mesh or group to export
 * @param {Object} [options]
 * @param {boolean} [options.convertYUpToZUp=true] - Set false if your Three.js scene already uses Z-up
 * @param {boolean} [options.groundToBed=true] - Shifts tz so the lowest vertex sits at Z = 0
 * @param {number} [options.precision=6] - Decimal precision for exported matrix floats
 * @returns {{ transformString: string, matrix4: THREE.Matrix4, minZOffset: number }}
 */
export function object3DTo3mfTransform(object3D, options = {}) {
  const {
    convertYUpToZUp = true,
    groundToBed = true,
    precision = 6,
  } = options;

  object3D.updateWorldMatrix(true, true);

  // 1. Convert world matrix into 3MF Z-up coordinate space
  const finalMat = new THREE.Matrix4().copy(object3D.matrixWorld);
  if (convertYUpToZUp) {
    finalMat
      .premultiply(BASIS_Y_UP_TO_Z_UP)
      .multiply(BASIS_Z_UP_TO_Y_UP);
  }

  // 2. Compute exact Z_min across all child geometries in 3MF space so the part lands at Z = 0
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

      // Relative transform from child mesh to target object3D root
      localToRoot.multiplyMatrices(rootInverse, child.matrixWorld);
      if (convertYUpToZUp) {
        localToRoot
          .premultiply(BASIS_Y_UP_TO_Z_UP)
          .multiply(BASIS_Z_UP_TO_Y_UP);
      }

      const fullVertexTransform = new THREE.Matrix4().multiplyMatrices(finalMat, localToRoot);

      for (let i = 0; i < pos.count; i++) {
        vertex.fromBufferAttribute(pos, i).applyMatrix4(fullVertexTransform);
        if (vertex.z < globalMinZ) {
          globalMinZ = vertex.z;
        }
      }
    });

    if (Number.isFinite(globalMinZ)) {
      minZOffset = -globalMinZ;
      finalMat.elements[14] += minZOffset; // elements[14] is tz in column-major THREE.Matrix4
    }
  }

  // 3. Extract 3x4 affine entries in 3MF row-major order:
  //    THREE.Matrix4 stores elements column-major:
  //    [ m00(0), m10(1), m20(2), 0(3),
  //      m01(4), m11(5), m21(6), 0(7),
  //      m02(8), m12(9), m22(10), 0(11),
  //      tx(12), ty(13), tz(14), 1(15) ]
  const e = finalMat.elements;
  const clean = (n) => {
    const rounded = Number(n.toFixed(precision));
    return Object.is(rounded, -0) ? 0 : rounded;
  };

  const rowMajor12 = [
    clean(e[0]), clean(e[4]), clean(e[8]),   // Row 0: m00, m01, m02
    clean(e[1]), clean(e[5]), clean(e[9]),   // Row 1: m10, m11, m12
    clean(e[2]), clean(e[6]), clean(e[10]),  // Row 2: m20, m21, m22
    clean(e[12]), clean(e[13]), clean(e[14]) // Row 3: tx,  ty,  tz
  ];

  return {
    transformString: rowMajor12.join(' '),
    matrix4: finalMat,
    minZOffset,
  };
}