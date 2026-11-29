import * as THREE from 'three';
import JSZip from 'jszip';
import {
  DEFAULT_FILAMENT_PALETTE,
  applyTriangleFilamentColors,
  decodePaintColorDominantSlot,
  normalizeHexColor,
} from './paintColor.js';

/**
 * Parses a 3MF 12-value affine transform string ("m00 m01 m02 m10 m11 m12 m20 m21 m22 tx ty tz")
 * into a THREE.Matrix4 (row-vector post-multiply convention in 3MF spec).
 */
export function parse3mfTransformString(str) {
  const mat = new THREE.Matrix4();
  if (!str) return mat;
  const nums = str.trim().split(/\s+/).map(Number);
  if (nums.length !== 12 || nums.some(Number.isNaN)) return mat;
  mat.set(
    nums[0], nums[3], nums[6], nums[9],
    nums[1], nums[4], nums[7], nums[10],
    nums[2], nums[5], nums[8], nums[11],
    0, 0, 0, 1
  );
  return mat;
}

function getXmlParser() {
  if (typeof DOMParser !== 'undefined') return new DOMParser();
  throw new Error('DOMParser is not available in this environment.');
}

function normalizeZipPath(path) {
  return path.replace(/^\/+/, '').replace(/\\/g, '/');
}

function findZipEntry(zip, targetPath) {
  const normalized = normalizeZipPath(targetPath).toLowerCase();
  for (const key of Object.keys(zip.files)) {
    if (normalizeZipPath(key).toLowerCase() === normalized) {
      return zip.files[key];
    }
  }
  return null;
}

function parseProjectSettings(jsonText) {
  const palette = [...DEFAULT_FILAMENT_PALETTE];
  if (!jsonText) return { palette, raw: null };
  try {
    const data = JSON.parse(jsonText);
    if (Array.isArray(data.filament_colour) && data.filament_colour.length > 0) {
      for (let i = 0; i < data.filament_colour.length; i++) {
        palette[i] = normalizeHexColor(data.filament_colour[i], palette[i % palette.length]);
      }
    }
    return { palette, raw: data };
  } catch {
    return { palette, raw: null };
  }
}

function parseModelSettings(xmlText) {
  const objectExtruders = new Map(); // objectId -> extruder
  const partExtruders = new Map(); // `${objectId}:${partId}` and global partId -> extruder
  const objectNames = new Map();

  if (!xmlText) return { objectExtruders, partExtruders, objectNames };
  const doc = getXmlParser().parseFromString(xmlText, 'application/xml');

  const objects = doc.getElementsByTagName('object');
  for (const objEl of objects) {
    const objId = objEl.getAttribute('id');
    if (!objId) continue;

    for (const child of objEl.children) {
      if (child.tagName === 'metadata') {
        const key = child.getAttribute('key');
        const val = child.getAttribute('value');
        if (key === 'extruder' && val) {
          objectExtruders.set(objId, Math.max(1, parseInt(val, 10) || 1));
        } else if (key === 'name' && val) {
          objectNames.set(objId, val);
        }
      } else if (child.tagName === 'part') {
        const partId = child.getAttribute('id');
        if (!partId) continue;
        for (const pMeta of child.getElementsByTagName('metadata')) {
          if (pMeta.getAttribute('key') === 'extruder') {
            const ext = Math.max(1, parseInt(pMeta.getAttribute('value'), 10) || 1);
            partExtruders.set(`${objId}:${partId}`, ext);
            partExtruders.set(partId, ext);
          }
        }
      }
    }
  }

  return { objectExtruders, partExtruders, objectNames };
}

function parseModelResources(xmlText, modelPath, defaultExtruderLookup) {
  const doc = getXmlParser().parseFromString(xmlText, 'application/xml');
  const objects = new Map(); // id -> { id, name, meshData, components }
  const buildItems = [];

  // Optional 3MF base materials / color groups fallback
  const baseMaterials = new Map(); // groupId -> [hex, ...]
  for (const bm of doc.getElementsByTagName('basematerials')) {
    const gid = bm.getAttribute('id');
    const colors = [];
    for (const base of bm.getElementsByTagName('base')) {
      colors.push(normalizeHexColor(base.getAttribute('displaycolor'), '#cccccc'));
    }
    if (gid) baseMaterials.set(gid, colors);
  }

  for (const objEl of doc.getElementsByTagName('object')) {
    const id = objEl.getAttribute('id');
    if (!id) continue;
    const name = objEl.getAttribute('name') || `Object ${id}`;
    const objPid = objEl.getAttribute('pid');
    const objPindex = objEl.getAttribute('pindex');

    let meshData = null;
    const meshEl = objEl.getElementsByTagName('mesh')[0];
    if (meshEl) {
      const verts = [];
      const vertexEls = meshEl.getElementsByTagName('vertex');
      for (const v of vertexEls) {
        verts.push(
          parseFloat(v.getAttribute('x')) || 0,
          parseFloat(v.getAttribute('y')) || 0,
          parseFloat(v.getAttribute('z')) || 0
        );
      }

      const triEls = meshEl.getElementsByTagName('triangle');
      const positions = new Float32Array(triEls.length * 9);
      const triangleFilamentIds = new Uint16Array(triEls.length);

      const defaultSlot = defaultExtruderLookup(id, objPid, objPindex);

      for (let i = 0; i < triEls.length; i++) {
        const tri = triEls[i];
        const i1 = (parseInt(tri.getAttribute('v1'), 10) || 0) * 3;
        const i2 = (parseInt(tri.getAttribute('v2'), 10) || 0) * 3;
        const i3 = (parseInt(tri.getAttribute('v3'), 10) || 0) * 3;

        const out = i * 9;
        positions[out] = verts[i1];
        positions[out + 1] = verts[i1 + 1];
        positions[out + 2] = verts[i1 + 2];
        positions[out + 3] = verts[i2];
        positions[out + 4] = verts[i2 + 1];
        positions[out + 5] = verts[i2 + 2];
        positions[out + 6] = verts[i3];
        positions[out + 7] = verts[i3 + 1];
        positions[out + 8] = verts[i3 + 2];

        const paintAttr =
          tri.getAttribute('paint_color') ||
          tri.getAttribute('slic3rpe:mmu_segmentation');

        let slot = defaultSlot;
        if (paintAttr) {
          slot = decodePaintColorDominantSlot(paintAttr, defaultSlot);
        } else {
          const tPid = tri.getAttribute('pid') || objPid;
          const tPindex = tri.getAttribute('p1') || tri.getAttribute('pindex') || objPindex;
          if (tPid && tPindex !== null && tPindex !== undefined) {
            const idx = parseInt(tPindex, 10);
            if (!Number.isNaN(idx)) slot = idx + 1;
          }
        }
        triangleFilamentIds[i] = Math.max(1, slot);
      }

      meshData = { positions, triangleFilamentIds };
    }

    const components = [];
    const compContainer = objEl.getElementsByTagName('components')[0];
    if (compContainer) {
      for (const comp of compContainer.getElementsByTagName('component')) {
        const refId = comp.getAttribute('objectid');
        if (!refId) continue;
        // Support p:path attribute for external sub-models in 3D/Objects/*.model
        const refPath =
          comp.getAttribute('p:path') ||
          comp.getAttribute('path') ||
          modelPath;
        const transformStr = comp.getAttribute('transform');
        components.push({
          objectId: refId,
          path: normalizeZipPath(refPath),
          matrix: parse3mfTransformString(transformStr),
        });
      }
    }

    objects.set(id, { id, name, meshData, components });
  }

  const buildEl = doc.getElementsByTagName('build')[0];
  if (buildEl) {
    for (const item of buildEl.getElementsByTagName('item')) {
      const objectId = item.getAttribute('objectid');
      if (!objectId) continue;
      buildItems.push({
        objectId,
        path: normalizeZipPath(modelPath),
        matrix: parse3mfTransformString(item.getAttribute('transform')),
        partnumber: item.getAttribute('partnumber') || null,
      });
    }
  }

  return { objects, buildItems, baseMaterials };
}

/**
 * Loads a `.3mf` ArrayBuffer into Three.js Group/Mesh objects, preserving
 * component/item hierarchies, Bambu/Orca filament palettes, and per-triangle
 * `paint_color` filament assignments.
 *
 * @param {ArrayBuffer} buffer
 * @param {string} [fileName='model.3mf']
 * @returns {Promise<{ objects: THREE.Group[], palette: string[], archiveContext: Object }>}
 */
export async function loadThreeMF(buffer, fileName = 'model.3mf') {
  const zip = await JSZip.loadAsync(buffer);

  const projectEntry = findZipEntry(zip, 'Metadata/project_settings.config');
  const projectText = projectEntry ? await projectEntry.async('string') : null;
  const { palette, raw: projectSettings } = parseProjectSettings(projectText);

  const modelSettingsEntry = findZipEntry(zip, 'Metadata/model_settings.config');
  const modelSettingsText = modelSettingsEntry ? await modelSettingsEntry.async('string') : null;
  const modelSettings = parseModelSettings(modelSettingsText);

  // Parse all .model files in the archive (3D/3dmodel.model and 3D/Objects/*.model)
  const modelsByPath = new Map();
  let mainModelPath = '3D/3dmodel.model';

  for (const rawKey of Object.keys(zip.files)) {
    const key = normalizeZipPath(rawKey);
    if (!key.toLowerCase().endsWith('.model') || zip.files[rawKey].dir) continue;
    const xmlText = await zip.files[rawKey].async('string');
    const isMain = key.toLowerCase() === '3d/3dmodel.model';
    if (isMain) mainModelPath = key;

    const parsed = parseModelResources(xmlText, key, (objId) => {
      return (
        modelSettings.objectExtruders.get(objId) ||
        modelSettings.partExtruders.get(objId) ||
        1
      );
    });
    modelsByPath.set(key.toLowerCase(), parsed);
  }

  const mainModel = modelsByPath.get(mainModelPath.toLowerCase());
  if (!mainModel) {
    throw new Error('Invalid .3mf archive: missing 3D/3dmodel.model');
  }

  // Merge baseMaterials colors into palette if no project_settings.config was provided
  if (!projectSettings && mainModel.baseMaterials.size > 0) {
    const firstGroup = mainModel.baseMaterials.values().next().value;
    for (let i = 0; i < firstGroup.length; i++) {
      palette[i] = firstGroup[i];
    }
  }

  let maxUsedSlot = 1;

  function buildNode(modelPath, objectId, parentRootId, localMatrix) {
    const model = modelsByPath.get(modelPath.toLowerCase());
    if (!model) return null;
    const def = model.objects.get(objectId);
    if (!def) return null;

    const group = new THREE.Group();
    group.name = modelSettings.objectNames.get(objectId) || def.name || `Object ${objectId}`;
    group.applyMatrix4(localMatrix);

    // Override default extruder if a part-specific extruder is set for parentRootId:objectId
    const partSpecificExt =
      modelSettings.partExtruders.get(`${parentRootId}:${objectId}`) ||
      modelSettings.objectExtruders.get(objectId);

    if (def.meshData) {
      const { positions, triangleFilamentIds } = def.meshData;
      // Copy triangleFilamentIds so multiple instances don't alias
      const triSlots = new Uint16Array(triangleFilamentIds);
      if (partSpecificExt && partSpecificExt > 1) {
        // If object had default slot 1 and model_settings assigns part extruder, apply when uniform
        let allOne = true;
        for (let i = 0; i < triSlots.length; i++) {
          if (triSlots[i] !== 1) {
            allOne = false;
            break;
          }
        }
        if (allOne) triSlots.fill(partSpecificExt);
      }

      for (let i = 0; i < triSlots.length; i++) {
        if (triSlots[i] > maxUsedSlot) maxUsedSlot = triSlots[i];
      }

      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
      geometry.computeVertexNormals();
      applyTriangleFilamentColors(geometry, triSlots, palette);

      const material = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.52,
        metalness: 0.08,
      });

      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = group.name;
      mesh.userData = {
        triangleFilamentIds: triSlots,
        sourceFormat: '3mf',
        objectId,
        modelPath,
        defaultExtruder: partSpecificExt || modelSettings.objectExtruders.get(objectId) || 1,
      };
      group.add(mesh);
    }

    for (const comp of def.components) {
      const childNode = buildNode(comp.path, comp.objectId, parentRootId, comp.matrix);
      if (childNode) group.add(childNode);
    }

    return group;
  }

  const rootObjects = [];
  const itemsToBuild =
    mainModel.buildItems.length > 0
      ? mainModel.buildItems
      : Array.from(mainModel.objects.keys()).map((id) => ({
          objectId: id,
          path: mainModelPath,
          matrix: new THREE.Matrix4(),
        }));

  itemsToBuild.forEach((item, index) => {
    const node = buildNode(item.path, item.objectId, item.objectId, item.matrix);
    if (!node) return;
    if (!node.name || node.name.startsWith('Object ')) {
      const base = fileName.replace(/\.3mf$/i, '');
      node.name = itemsToBuild.length > 1 ? `${base} #${index + 1}` : base;
    }
    node.userData = {
      ...node.userData,
      sourceFormat: '3mf',
      buildItemIndex: index,
      objectId: item.objectId,
      sourceFileName: fileName,
    };
    rootObjects.push(node);
  });

  const activePalette = palette.slice(0, Math.max(4, maxUsedSlot));

  return {
    objects: rootObjects,
    palette: activePalette,
    archiveContext: {
      zip,
      mainModelPath,
      fileName,
      hasProjectSettings: Boolean(projectEntry),
      hasModelSettings: Boolean(modelSettingsEntry),
    },
  };
}
