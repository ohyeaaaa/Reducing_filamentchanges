import * as THREE from 'three';

/**
 * Unconstrained multi-part auto-arrange on Z = 0 with a 10 mm clearance gap.
 * Never enforces fixed plate boundaries — grows layout cleanly for any part count/size.
 *
 * @param {THREE.Object3D[]} objects
 * @param {number} [gapMm=10]
 */
export function autoArrangeObjectsOnBed(objects, gapMm = 10) {
  if (!objects || objects.length === 0) return [];

  // Measure each object's current world-space axis-aligned bounding box
  const entries = [];
  let totalArea = 0;
  let maxW = 0;

  for (const obj of objects) {
    obj.updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(obj);
    if (box.isEmpty()) continue;

    const size = new THREE.Vector3();
    box.getSize(size);
    const w = Math.max(1, size.x);
    const d = Math.max(1, size.y);
    totalArea += (w + gapMm) * (d + gapMm);
    if (w > maxW) maxW = w;

    entries.push({ obj, box, w, d });
  }

  if (entries.length === 0) return [];

  // Sort largest footprint first (shelf packing)
  entries.sort((a, b) => b.w * b.d - a.w * a.d);

  const targetRowWidth = Math.max(maxW, Math.sqrt(totalArea) * 1.15);

  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  const placements = [];

  for (const item of entries) {
    if (cursorX > 0 && cursorX + item.w > targetRowWidth) {
      cursorX = 0;
      cursorY += rowHeight + gapMm;
      rowHeight = 0;
    }

    placements.push({
      ...item,
      targetMinX: cursorX,
      targetMinY: cursorY,
    });

    cursorX += item.w + gapMm;
    if (item.d > rowHeight) rowHeight = item.d;
  }

  // Compute overall bounding box to center layout around (0, 0) in XY
  let layoutMaxX = 0;
  let layoutMaxY = 0;
  for (const p of placements) {
    layoutMaxX = Math.max(layoutMaxX, p.targetMinX + p.w);
    layoutMaxY = Math.max(layoutMaxY, p.targetMinY + p.d);
  }
  const offsetX = -layoutMaxX * 0.5;
  const offsetY = -layoutMaxY * 0.5;

  // Apply shifts so every object sits flush on Z = 0 with exact target XY min
  for (const p of placements) {
    const dx = p.targetMinX + offsetX - p.box.min.x;
    const dy = p.targetMinY + offsetY - p.box.min.y;
    const dz = -p.box.min.z;

    p.obj.position.x += dx;
    p.obj.position.y += dy;
    p.obj.position.z += dz;
    p.obj.updateWorldMatrix(true, true);
  }

  return placements.map((p) => ({
    name: p.obj.name,
    minX: p.targetMinX + offsetX,
    minY: p.targetMinY + offsetY,
    width: p.w,
    depth: p.d,
  }));
}
