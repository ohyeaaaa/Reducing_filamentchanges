import { describe, it, expect, beforeAll } from 'vitest';
import * as THREE from 'three';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';

import {
  decodePaintColorDominantSlot,
  encodePaintColorSlot,
} from '../src/io/paintColor.js';
import { loadThreeMF, parse3mfTransformString } from '../src/io/threeMfLoader.js';
import {
  loadSTL,
  splitDisjointShells,
  floodFillPaintByAngle,
  floodFillPaintBySlot,
  reassignMeshSlot,
  ensureMeshParts,
  assignPartSlot,
} from '../src/io/stlLoader.js';
import { generateSampleFile } from '../src/io/sampleGenerator.js';
import {
  exportToThreeMF,
  exportToBinarySTL,
  object3DTo3mfTransform,
} from '../src/io/exporter.js';

beforeAll(() => {
  const dom = new JSDOM('');
  globalThis.DOMParser = dom.window.DOMParser;
  globalThis.XMLSerializer = dom.window.XMLSerializer;
});

describe('paint_color decoding & encoding', () => {
  it('decodes single-slot and extended slots (4+)', () => {
    expect(decodePaintColorDominantSlot('4', 1)).toBe(1);
    expect(decodePaintColorDominantSlot('8', 1)).toBe(2);
    expect(decodePaintColorDominantSlot('0C', 1)).toBe(3);
    expect(decodePaintColorDominantSlot('1C', 1)).toBe(4);
    expect(decodePaintColorDominantSlot('3C', 1)).toBe(6);
  });

  it('round-trips encodePaintColorSlot -> decodePaintColorDominantSlot', () => {
    for (let slot = 1; slot <= 8; slot++) {
      const encoded = encodePaintColorSlot(slot, 1);
      const decoded = decodePaintColorDominantSlot(encoded, 1);
      expect(decoded).toBe(slot);
    }
  });

  it('picks dominant slot on subdivided triangle', () => {
    // Root splitCode=1 (2 children), child0=slot1('4'), child1=slot2('8') -> tie -> first or slot2
    // Root splitCode=2 (3 children), two children slot2('8') and one slot1('4')
    // Reverse order: root nibble = 0b0010 = '2', child0='8', child1='8', child2='4' -> string '4882'
    expect(decodePaintColorDominantSlot('4882', 1)).toBe(2);
  });
});

describe('.3MF load & transform export round-trip', () => {
  it('parses 3MF matrix strings faithfully per 3MF row-vector convention', () => {
    const str = '1 0 0 0 0 1 0 -1 0 10 20 30';
    const mat = parse3mfTransformString(str);
    const pt = new THREE.Vector3(1, 2, 3).applyMatrix4(mat);
    // [1, 2, 3, 1] * M -> x=1+10=11, y=-3+20=17, z=2+30=32
    expect(pt.x).toBeCloseTo(11, 5);
    expect(pt.y).toBeCloseTo(17, 5);
    expect(pt.z).toBeCloseTo(32, 5);
  });

  it('loads bracket .3mf, rotates 90° X, exports .3mf, and preserves grounded geometry & settings', async () => {
    const { buffer, fileName } = await generateSampleFile('bracket');
    const loaded = await loadThreeMF(buffer, fileName);

    expect(loaded.objects).toHaveLength(1);
    expect(loaded.palette[0]).toBe('#2563eb');
    expect(loaded.palette[1]).toBe('#f97316');

    const obj = loaded.objects[0];
    obj.rotation.x = Math.PI / 2;
    obj.updateWorldMatrix(true, true);

    const { transformString } = object3DTo3mfTransform(obj, {
      convertYUpToZUp: false,
      groundToBed: true,
    });
    expect(transformString.split(' ')).toHaveLength(12);

    const exportedBlob = await exportToThreeMF(
      loaded.objects,
      loaded.palette,
      loaded.archiveContext
    );
    const exportedBuf = await exportedBlob.arrayBuffer();
    const reloaded = await loadThreeMF(exportedBuf, 'reloaded.3mf');

    expect(reloaded.objects).toHaveLength(1);
    reloaded.objects[0].updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(reloaded.objects[0]);
    const size = new THREE.Vector3();
    box.getSize(size);

    // Original bracket was 70 x 28 x 70 (X=70, Y=28, Z=70). After 90° X rot: Y=70, Z=28!
    expect(box.min.z).toBeCloseTo(0, 3);
    expect(size.x).toBeCloseTo(70, 2);
    expect(size.y).toBeCloseTo(70, 2);
    expect(size.z).toBeCloseTo(28, 2);

    // Check Metadata/project_settings.config preserved
    const zip = await JSZip.loadAsync(exportedBuf);
    const ps = JSON.parse(await zip.file('Metadata/project_settings.config').async('string'));
    expect(ps.filament_colour).toEqual(loaded.palette);
  });

  it('omits removed assembly parts from exported .3MF', async () => {
    const { buffer, fileName } = await generateSampleFile('assembly');
    const loaded = await loadThreeMF(buffer, fileName);
    expect(loaded.objects).toHaveLength(3);

    const remaining = [loaded.objects[0], loaded.objects[2]];
    const exportedBlob = await exportToThreeMF(
      remaining,
      loaded.palette,
      loaded.archiveContext
    );
    const reloaded = await loadThreeMF(await exportedBlob.arrayBuffer(), 'trimmed.3mf');
    expect(reloaded.objects).toHaveLength(2);
    expect(reloaded.objects.map((o) => o.name)).toEqual(['Core Housing', 'Side Rail']);
  });

  it('persists repainted .3MF regions and slot reassignments on export', async () => {
    const { buffer, fileName } = await generateSampleFile('bracket');
    const loaded = await loadThreeMF(buffer, fileName);
    const mesh = loaded.objects[0].children[0];

    // Find a triangle currently assigned to slot 2 (front face) and flood-fill region to slot 4
    const frontTriIdx = mesh.userData.triangleFilamentIds.indexOf(2);
    expect(frontTriIdx).toBeGreaterThanOrEqual(0);
    const painted = floodFillPaintBySlot(mesh, frontTriIdx, 4, loaded.palette);
    expect(painted).toBe(2);

    // Reassign slot 3 -> slot 1 via reassignMeshSlot
    const reassigned = reassignMeshSlot(mesh, 3, 1, loaded.palette);
    expect(reassigned).toBe(2);

    const exportedBlob = await exportToThreeMF(
      loaded.objects,
      loaded.palette,
      loaded.archiveContext
    );
    const reloaded = await loadThreeMF(await exportedBlob.arrayBuffer(), 'repainted.3mf');
    const reloadedSlots = reloaded.objects[0].children[0].userData.triangleFilamentIds;

    expect(reloadedSlots[frontTriIdx]).toBe(4);
    expect(reloadedSlots.includes(3)).toBe(false);
  });

  it('keeps distinct parts separate when reassigned to the same filament slot', async () => {
    const { buffer, fileName } = await generateSampleFile('bracket');
    const loaded = await loadThreeMF(buffer, fileName);
    const mesh = loaded.objects[0].children[0];

    const partsBefore = ensureMeshParts(mesh);
    expect(partsBefore).toHaveLength(3); // Base (Slot 1), Front (Slot 2), Right (Slot 3)

    const part2 = partsBefore.find((p) => p.slot === 2);
    expect(part2).toBeTruthy();

    // Change Part 2 to Slot 1 (same as Part 1)
    assignPartSlot(mesh, part2.id, 1, loaded.palette);
    const partsAfterSameColor = ensureMeshParts(mesh);
    expect(partsAfterSameColor).toHaveLength(3);
    expect(partsAfterSameColor.find((p) => p.id === part2.id).slot).toBe(1);

    // Change Part 2 independently to Slot 4 without affecting Part 1
    assignPartSlot(mesh, part2.id, 4, loaded.palette);
    expect(mesh.userData.parts.find((p) => p.id === part2.id).slot).toBe(4);
    expect(mesh.userData.parts.filter((p) => p.slot === 1)).toHaveLength(1);
  });

  it('prunes removed objects from Bambu model_settings (<assemble>, <plate>, <object>), renumbers plates, and centers on plate', async () => {
    const { buffer, fileName } = await generateSampleFile('assembly');
    const baseZip = await JSZip.loadAsync(buffer);

    baseZip.file(
      'Metadata/model_settings.config',
      `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="1"><metadata key="extruder" value="1"/><metadata key="name" value="Core Housing"/></object>
  <object id="2"><metadata key="extruder" value="2"/><metadata key="name" value="Accent Cap"/></object>
  <object id="3"><metadata key="extruder" value="1"/><metadata key="name" value="Side Rail"/></object>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="gcode_file" value="Metadata/plate_1.gcode"/>
    <model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance>
    <model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="0"/></model_instance>
  </plate>
  <plate>
    <metadata key="plater_id" value="2"/>
    <model_instance><metadata key="object_id" value="3"/><metadata key="instance_id" value="0"/></model_instance>
  </plate>
  <assemble>
    <assemble_item object_id="1" instance_id="0" transform="1 0 0 0 1 0 0 0 1 0 0 0" offset="0 0 0"/>
    <assemble_item object_id="2" instance_id="0" transform="1 0 0 0 1 0 0 0 1 0 0 0" offset="0 0 0"/>
    <assemble_item object_id="3" instance_id="0" transform="1 0 0 0 1 0 0 0 1 0 0 0" offset="0 0 0"/>
  </assemble>
</config>`
    );
    baseZip.file(
      'Metadata/slice_info.config',
      `<?xml version="1.0" encoding="UTF-8"?><config><header><header_item key="X-BBL-Client-Type" value="slicer"/></header><plate><metadata key="index" value="2"/></plate></config>`
    );
    baseZip.file(
      'Metadata/cut_information.xml',
      `<?xml version="1.0" encoding="UTF-8"?><objects><object id="1"><cut_id id="0" check_sum="1" connectors_cnt="0"/></object></objects>`
    );
    baseZip.file(
      'Metadata/project_settings.config',
      JSON.stringify({
        printable_area: ['0x0', '256x0', '256x256', '0x256'],
        filament_colour: ['#2563eb', '#f97316', '#eab308', '#22c55e', '#ec4899', '#a855f7'],
      })
    );

    const bambuBuf = await baseZip.generateAsync({ type: 'arraybuffer' });
    const loaded = await loadThreeMF(bambuBuf, fileName);
    expect(loaded.objects).toHaveLength(3);

    const kept = loaded.objects.filter((o) => o.userData.objectId === '3');
    kept[0].position.set(0, 0, 0);
    kept[0].updateWorldMatrix(true, true);

    const exportedBlob = await exportToThreeMF(kept, loaded.palette, loaded.archiveContext);
    const exportedBuf = await exportedBlob.arrayBuffer();
    const outZip = await JSZip.loadAsync(exportedBuf);

    const msXml = await outZip.file('Metadata/model_settings.config').async('string');
    const msDoc = new DOMParser().parseFromString(msXml, 'application/xml');

    const cfgObjIds = Array.from(msDoc.getElementsByTagName('object')).map((e) => e.getAttribute('id'));
    expect(cfgObjIds).toEqual(['3']);

    const asmObjIds = Array.from(msDoc.getElementsByTagName('assemble_item')).map((e) =>
      e.getAttribute('object_id')
    );
    expect(asmObjIds).toEqual(['3']);

    const plates = Array.from(msDoc.getElementsByTagName('plate'));
    expect(plates).toHaveLength(1);
    const platerId = Array.from(plates[0].children).find(
      (c) => c.tagName === 'metadata' && c.getAttribute('key') === 'plater_id'
    );
    expect(platerId?.getAttribute('value')).toBe('1');

    const sliceXml = await outZip.file('Metadata/slice_info.config').async('string');
    const sliceDoc = new DOMParser().parseFromString(sliceXml, 'application/xml');
    expect(sliceDoc.getElementsByTagName('plate')).toHaveLength(0);
    expect(outZip.file('Metadata/cut_information.xml')).toBeNull();

    const outPs = JSON.parse(await outZip.file('Metadata/project_settings.config').async('string'));
    expect(outPs.filament_colour).toHaveLength(6);

    const reloaded = await loadThreeMF(exportedBuf, 'bambu-trimmed.3mf');
    expect(reloaded.objects).toHaveLength(1);
    reloaded.objects[0].updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(reloaded.objects[0]);
    const center = box.getCenter(new THREE.Vector3());
    expect(box.min.z).toBeCloseTo(0, 3);
    expect(center.x).toBeCloseTo(128, 1);
    expect(center.y).toBeCloseTo(128, 1);
  });

  it('remaps instance_id in <assemble_item> and <model_instance> when an earlier instance is removed', async () => {
    const { buffer, fileName } = await generateSampleFile('bracket');
    const baseZip = await JSZip.loadAsync(buffer);

    const mXml = await baseZip.file('3D/3dmodel.model').async('string');
    const mDoc = new DOMParser().parseFromString(mXml, 'application/xml');
    const buildEl = mDoc.getElementsByTagName('build')[0];
    const item0 = buildEl.getElementsByTagName('item')[0];
    const item1 = item0.cloneNode(true);
    item1.setAttribute('transform', '1 0 0 0 1 0 0 0 1 80 0 0');
    buildEl.appendChild(item1);
    baseZip.file('3D/3dmodel.model', new XMLSerializer().serializeToString(mDoc));

    baseZip.file(
      'Metadata/model_settings.config',
      `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="1"><metadata key="extruder" value="1"/><metadata key="name" value="Color Bracket"/></object>
  <plate>
    <metadata key="plater_id" value="1"/>
    <model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance>
    <model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="1"/></model_instance>
  </plate>
  <assemble>
    <assemble_item object_id="1" instance_id="0" transform="1 0 0 0 1 0 0 0 1 0 0 0" offset="0 0 0"/>
    <assemble_item object_id="1" instance_id="1" transform="1 0 0 0 1 0 0 0 1 80 0 0" offset="0 0 0"/>
  </assemble>
</config>`
    );

    const loaded = await loadThreeMF(await baseZip.generateAsync({ type: 'arraybuffer' }), fileName);
    expect(loaded.objects).toHaveLength(2);

    const exportedBlob = await exportToThreeMF(
      [loaded.objects[1]],
      loaded.palette,
      loaded.archiveContext
    );
    const outZip = await JSZip.loadAsync(await exportedBlob.arrayBuffer());
    const msDoc = new DOMParser().parseFromString(
      await outZip.file('Metadata/model_settings.config').async('string'),
      'application/xml'
    );

    const assembleItems = Array.from(msDoc.getElementsByTagName('assemble_item'));
    expect(assembleItems).toHaveLength(1);
    expect(assembleItems[0].getAttribute('instance_id')).toBe('0');

    const modelInstances = Array.from(msDoc.getElementsByTagName('model_instance'));
    expect(modelInstances).toHaveLength(1);
    const instMeta = Array.from(modelInstances[0].getElementsByTagName('metadata')).find(
      (m) => m.getAttribute('key') === 'instance_id'
    );
    expect(instMeta?.getAttribute('value')).toBe('0');
  });
});

describe('.STL loader, shell split, flood-fill paint, and STL->3MF export', () => {
  it('splits 3 disjoint shells and flood-fills coplanar faces (<15°)', async () => {
    const { buffer, fileName } = await generateSampleFile('stl-vase');
    const loaded = loadSTL(buffer, fileName);
    expect(loaded.objects).toHaveLength(1);

    const mesh = loaded.objects[0].children[0];
    const { shellCount, triangleFilamentIds } = splitDisjointShells(mesh);
    expect(shellCount).toBe(3);
    expect(new Set(triangleFilamentIds).size).toBe(3);

    // Flood-fill face 0 with slot 4: a box face has 2 coplanar triangles
    const paintedCount = floodFillPaintByAngle(mesh, 0, 4);
    expect(paintedCount).toBe(2);
    expect(mesh.userData.triangleFilamentIds[0]).toBe(4);

    // Export painted STL to .3MF and verify slot 4 survives round-trip
    const exported3mf = await exportToThreeMF(loaded.objects, loaded.palette, null);
    const reloaded = await loadThreeMF(await exported3mf.arrayBuffer(), 'painted.3mf');
    const reloadedMesh = reloaded.objects[0].children[0];
    expect(reloadedMesh.userData.triangleFilamentIds[0]).toBe(4);

    // Export binary STL
    const stlBlob = exportToBinarySTL(loaded.objects);
    expect(stlBlob.size).toBe(84 + 36 * 50);
  });

  it('parses ASCII STL files', () => {
    const ascii = `solid tri
      facet normal 0 0 1
        outer loop
          vertex 0 0 0
          vertex 10 0 0
          vertex 0 10 0
        endloop
      endfacet
    endsolid tri`;
    const buf = new TextEncoder().encode(ascii).buffer;
    const loaded = loadSTL(buf, 'ascii.stl');
    expect(loaded.objects[0].children[0].geometry.attributes.position.count).toBe(3);
  });
});
