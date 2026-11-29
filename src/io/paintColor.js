import * as THREE from 'three';

export const DEFAULT_FILAMENT_PALETTE = [
  '#3b82f6', // Slot 1: Cobalt Blue
  '#f97316', // Slot 2: Safety Orange
  '#eab308', // Slot 3: Signal Yellow
  '#22c55e', // Slot 4: Emerald Green
  '#ec4899', // Slot 5: Magenta
  '#a855f7', // Slot 6: Violet
  '#06b6d4', // Slot 7: Cyan
  '#e2e8f0', // Slot 8: Matte White
];

/**
 * Decodes a Bambu Studio / OrcaSlicer per-triangle `paint_color` (or `slic3rpe:mmu_segmentation`)
 * hex string into a dominant 1-based filament/extruder slot ID.
 *
 * @param {string | null | undefined} hexStr
 * @param {number} defaultExtruder - Fallback 1-based extruder ID
 * @returns {number} 1-based filament slot ID
 */
export function decodePaintColorDominantSlot(hexStr, defaultExtruder = 1) {
  if (!hexStr || typeof hexStr !== 'string') return defaultExtruder;
  const clean = hexStr.trim();
  if (clean.length === 0) return defaultExtruder;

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
    const splitCode = nibble & 0b0011;
    const rawColorCode = (nibble >> 2) & 0b11;

    let slotId = defaultExtruder;
    if (rawColorCode === 1) {
      slotId = 1;
    } else if (rawColorCode === 2) {
      slotId = 2;
    } else if (rawColorCode === 3) {
      const extNibble = cursor < nibbles.length ? nibbles[cursor++] : 0;
      slotId = 3 + extNibble;
    }

    if (splitCode === 0) {
      areaBySlot.set(slotId, (areaBySlot.get(slotId) || 0) + areaWeight);
    } else {
      const numChildren = splitCode + 1;
      const childWeight = areaWeight / numChildren;
      for (let c = 0; c < numChildren; c++) {
        parseNode(childWeight);
      }
    }
  }

  parseNode(1.0);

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

/**
 * Encodes a single 1-based filament slot ID into a Bambu/Orca `paint_color` hex string.
 */
export function encodePaintColorSlot(slotId, defaultExtruder = 1) {
  if (!slotId || slotId === defaultExtruder) return '';
  if (slotId === 1) return '4';
  if (slotId === 2) return '8';
  if (slotId >= 3 && slotId <= 18) {
    const extHex = (slotId - 3).toString(16).toUpperCase();
    return `${extHex}C`;
  }
  return '4';
}

/**
 * Normalizes a hex color string to #RRGGBB.
 */
export function normalizeHexColor(hex, fallback = '#3b82f6') {
  if (!hex || typeof hex !== 'string') return fallback;
  const cleaned = hex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(cleaned)) return cleaned.toLowerCase();
  if (/^#[0-9a-fA-F]{8}$/.test(cleaned)) return cleaned.slice(0, 7).toLowerCase();
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) return `#${cleaned.toLowerCase()}`;
  return fallback;
}

/**
 * Rebuilds a mesh's non-indexed vertex `color` BufferAttribute from `triangleFilamentIds`
 * and the active filament hex palette.
 */
export function applyTriangleFilamentColors(geometry, triangleFilamentIds, palette) {
  const pos = geometry.attributes.position;
  const triCount = triangleFilamentIds.length;
  const colors = new Float32Array(pos.count * 3);
  const tmpColor = new THREE.Color();

  // Pre-convert palette to linear RGB
  const paletteRGB = palette.map((hex) => {
    tmpColor.set(normalizeHexColor(hex));
    return [tmpColor.r, tmpColor.g, tmpColor.b];
  });

  for (let t = 0; t < triCount; t++) {
    const slot = Math.max(1, triangleFilamentIds[t] || 1);
    const rgb = paletteRGB[(slot - 1) % paletteRGB.length];
    const base = t * 9;
    colors[base] = rgb[0];
    colors[base + 1] = rgb[1];
    colors[base + 2] = rgb[2];
    colors[base + 3] = rgb[0];
    colors[base + 4] = rgb[1];
    colors[base + 5] = rgb[2];
    colors[base + 6] = rgb[0];
    colors[base + 7] = rgb[1];
    colors[base + 8] = rgb[2];
  }

  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.attributes.color.needsUpdate = true;
}
