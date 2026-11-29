/**
 * Decodes a Bambu Studio / OrcaSlicer per-triangle `paint_color` (or `slic3rpe:mmu_segmentation`)
 * hex string into a dominant 1-based filament/extruder slot ID.
 *
 * @param {string | null | undefined} hexStr - Raw attribute string from <triangle paint_color="...">
 * @param {number} defaultExtruder - Fallback 1-based extruder ID assigned to the parent object/volume
 * @returns {number} 1-based filament slot ID (e.g., 1, 2, 3, 4...)
 */
export function decodePaintColorDominantSlot(hexStr, defaultExtruder = 1) {
  if (!hexStr || typeof hexStr !== 'string') return defaultExtruder;
  const clean = hexStr.trim();
  if (clean.length === 0) return defaultExtruder;

  // Nibbles are stored in reverse order (rightmost hex char is the root node)
  const nibbles = [];
  for (let i = clean.length - 1; i >= 0; i--) {
    const val = parseInt(clean[i], 16);
    if (!Number.isNaN(val)) nibbles.push(val);
  }
  if (nibbles.length === 0) return defaultExtruder;

  let cursor = 0;
  const areaBySlot = new Map();

  function parseNode(areaWeight) {
    if (cursor >= nibbles.length) {
      areaBySlot.set(defaultExtruder, (areaBySlot.get(defaultExtruder) || 0) + areaWeight);
      return;
    }

    const nibble = nibbles[cursor++];
    const splitCode = nibble & 0b0011;        // Low 2 bits: 0 = unsplit leaf, 1..3 = child count - 1
    const rawColorCode = (nibble >> 2) & 0b11; // High 2 bits: 0 = default, 1..2 = slot 1..2, 3 = extended

    let slotId = defaultExtruder;
    if (rawColorCode === 1) {
      slotId = 1;
    } else if (rawColorCode === 2) {
      slotId = 2;
    } else if (rawColorCode === 3) {
      // Extended slot escape: next nibble encodes (slot - 3)
      const extNibble = cursor < nibbles.length ? nibbles[cursor++] : 0;
      slotId = 3 + extNibble;
    }

    if (splitCode === 0) {
      // Leaf triangle: accumulate fractional area for this filament slot
      areaBySlot.set(slotId, (areaBySlot.get(slotId) || 0) + areaWeight);
    } else {
      // Subdivided into (splitCode + 1) sub-triangles, each with equal fractional area
      const numChildren = splitCode + 1;
      const childWeight = areaWeight / numChildren;
      for (let c = 0; c < numChildren; c++) {
        parseNode(childWeight);
      }
    }
  }

  parseNode(1.0);

  // Pick the filament slot covering the largest surface fraction of this triangle
  let bestSlot = defaultExtruder;
  let maxArea = -1;
  for (const [slot, area] of areaBySlot.entries()) {
    if (area > maxArea) {
      maxArea = area;
      bestSlot = slot;
    }
  }

  return bestSlot;
}