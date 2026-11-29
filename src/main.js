import * as THREE from 'three';
import { ViewportManager } from './viewport/ViewportManager.js';
import { loadThreeMF } from './io/threeMfLoader.js';
import {
  loadSTL,
  splitDisjointShells,
  floodFillPaintByAngle,
  floodFillPaintBySlot,
  ensureMeshParts,
  assignPartSlot,
} from './io/stlLoader.js';
import { generateSampleFile } from './io/sampleGenerator.js';
import { exportToThreeMF, exportToBinarySTL } from './io/exporter.js';
import { DEFAULT_FILAMENT_PALETTE, applyTriangleFilamentColors } from './io/paintColor.js';
import { evaluateZSlabOrientation, popcount32 } from './optimizer/zSlabEvaluator.js';
import { autoArrangeObjectsOnBed } from './optimizer/autoArrange.js';

const LAYER_HEIGHT = 0.2;

// Application State
const state = {
  objects: [],
  palette: [...DEFAULT_FILAMENT_PALETTE.slice(0, 4)],
  activeFilamentSlot: 1,
  archiveContext: null,
  optMode: 'assembly', // 'assembly' | 'per-part'
  presets: [],
  perPartResults: [],
  activePresetId: null,
  lastEval: null,
  paintToolMode: 'none', // 'none' | 'angle' | 'region'
  worker: null,
  workerJobId: 0,
};

// DOM Elements
const canvas = document.getElementById('viewport-canvas');
const fileInput = document.getElementById('file-input');
const dropOverlay = document.getElementById('drop-overlay');
const btnSampleMenu = document.getElementById('btn-sample-menu');
const sampleMenu = document.getElementById('sample-menu');

const btnRotate = document.getElementById('btn-mode-rotate');
const btnTranslate = document.getElementById('btn-mode-translate');
const btnSnap = document.getElementById('btn-snap-toggle');
const btnDropBed = document.getElementById('btn-drop-bed');

const statusDims = document.getElementById('status-dims');
const statusGrid = document.getElementById('status-grid');
const statusEvalTime = document.getElementById('status-eval-time');

const metricSwaps = document.getElementById('metric-swaps');
const metricTower = document.getElementById('metric-tower');
const metricPurge = document.getElementById('metric-purge');
const metricOverhang = document.getElementById('metric-overhang');
const metricLayers = document.getElementById('metric-layers');
const metricBed = document.getElementById('metric-bed');
const metricHeight = document.getElementById('metric-height');

const btnOptimize = document.getElementById('btn-optimize');
const btnAutoArrange = document.getElementById('btn-auto-arrange');
const optModeToggle = document.getElementById('opt-mode-toggle');
const optProgressWrap = document.getElementById('opt-progress-wrap');
const optProgressFill = document.getElementById('opt-progress-fill');
const optProgressText = document.getElementById('opt-progress-text');
const presetList = document.getElementById('preset-list');

const hotspotEnable = document.getElementById('hotspot-enable');
const hotspotSlider = document.getElementById('hotspot-slider');
const hotspotReadout = document.getElementById('hotspot-readout');
const hotspotHeatmap = document.getElementById('hotspot-heatmap');
const hotspotLayerInfo = document.getElementById('hotspot-layer-info');

const filamentPaletteEl = document.getElementById('filament-palette');
const btnAddSlot = document.getElementById('btn-add-slot');
const btnStlSplit = document.getElementById('btn-stl-split');
const btnStlPaint = document.getElementById('btn-stl-paint');
const btnRegionPaint = document.getElementById('btn-region-paint');
const paintHint = document.getElementById('paint-hint');
const partRegionsWrap = document.getElementById('part-regions-wrap');
const partRegionsEl = document.getElementById('part-regions');

const objectCountEl = document.getElementById('object-count');
const objectListEl = document.getElementById('object-list');

const btnExport3mf = document.getElementById('btn-export-3mf');
const btnExportStl = document.getElementById('btn-export-stl');

// Initialize 3D Viewport
const viewport = new ViewportManager(canvas, {
  onSelect: (obj) => {
    renderObjectList();
    updateStlToolsVisibility(obj);
  },
  onTransformChange: () => {
    state.activePresetId = null;
    renderPresets();
    runLiveEvaluation();
  },
  onTransformCommit: () => {
    runLiveEvaluation();
  },
  onPaintHit: (hit) => {
    handlePaintHit(hit);
  },
  onGridResize: (size) => {
    statusGrid.textContent = `Z=0 Bed (${size}×${size} mm dynamic)`;
  },
});

// Extract world-baked triangles for live evaluation or assembly optimization
function extractWorldMeshData(objects) {
  let totalVerts = 0;
  let totalTris = 0;

  for (const root of objects) {
    root.updateWorldMatrix(true, true);
    root.traverse((c) => {
      if (!c.isMesh || !c.geometry) return;
      const pos = c.geometry.attributes.position;
      if (!pos) return;
      totalVerts += pos.count;
      totalTris += Math.floor(pos.count / 3);
    });
  }

  const positions = new Float32Array(totalVerts * 3);
  const filamentIds = new Uint16Array(totalTris);
  const v = new THREE.Vector3();

  let vOffset = 0;
  let tOffset = 0;

  for (const root of objects) {
    root.traverse((c) => {
      if (!c.isMesh || !c.geometry) return;
      const pos = c.geometry.attributes.position;
      if (!pos) return;
      const mat = c.matrixWorld;
      const slots = c.userData?.triangleFilamentIds;
      const triCount = Math.floor(pos.count / 3);

      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(mat);
        positions[vOffset++] = v.x;
        positions[vOffset++] = v.y;
        positions[vOffset++] = v.z;
      }

      for (let t = 0; t < triCount; t++) {
        filamentIds[tOffset++] = slots ? slots[t] : 1;
      }
    });
  }

  return { positions, filamentIds };
}

// Extract per-object local-space triangles (relative to object root) for Per-Part Mode
function extractObjectLocalData(rootObj) {
  rootObj.updateWorldMatrix(true, true);
  const rootInv = new THREE.Matrix4().copy(rootObj.matrixWorld).invert();

  let totalVerts = 0;
  let totalTris = 0;
  rootObj.traverse((c) => {
    if (!c.isMesh || !c.geometry) return;
    const pos = c.geometry.attributes.position;
    if (!pos) return;
    totalVerts += pos.count;
    totalTris += Math.floor(pos.count / 3);
  });

  const positions = new Float32Array(totalVerts * 3);
  const filamentIds = new Uint16Array(totalTris);
  const v = new THREE.Vector3();
  const relMat = new THREE.Matrix4();

  let vOffset = 0;
  let tOffset = 0;
  rootObj.traverse((c) => {
    if (!c.isMesh || !c.geometry) return;
    const pos = c.geometry.attributes.position;
    if (!pos) return;
    relMat.multiplyMatrices(rootInv, c.matrixWorld);
    const slots = c.userData?.triangleFilamentIds;
    const triCount = Math.floor(pos.count / 3);

    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(relMat);
      positions[vOffset++] = v.x;
      positions[vOffset++] = v.y;
      positions[vOffset++] = v.z;
    }
    for (let t = 0; t < triCount; t++) {
      filamentIds[tOffset++] = slots ? slots[t] : 1;
    }
  });

  return {
    objectUuid: rootObj.uuid,
    name: rootObj.name,
    positions,
    filamentIds,
  };
}

function runLiveEvaluation() {
  if (state.objects.length === 0) {
    state.lastEval = null;
    updateMetricsUI(null);
    return;
  }

  const t0 = performance.now();
  const { positions, filamentIds } = extractWorldMeshData(state.objects);
  const res = evaluateZSlabOrientation(positions, filamentIds, null, null, {
    layerHeight: LAYER_HEIGHT,
    includeLayerMasks: true,
  });
  const elapsed = performance.now() - t0;

  state.lastEval = res;
  statusEvalTime.textContent = `Eval: ${elapsed.toFixed(1)} ms`;

  // Update bounding dimensions status
  const box = new THREE.Box3().setFromObject(viewport.modelsRoot);
  if (!box.isEmpty()) {
    const s = new THREE.Vector3();
    box.getSize(s);
    statusDims.textContent = `${s.x.toFixed(1)} × ${s.y.toFixed(1)} × ${s.z.toFixed(1)} mm`;
  }

  updateMetricsUI(res);
  updateHotspotInspector(res);
}

function updateMetricsUI(res) {
  if (!res) {
    metricSwaps.textContent = '—';
    metricTower.textContent = '—';
    metricPurge.textContent = '—';
    metricOverhang.textContent = '—';
    metricLayers.textContent = '—';
    metricBed.textContent = '—';
    metricHeight.textContent = '—';
    statusDims.textContent = 'No model loaded';
    statusEvalTime.textContent = 'Eval: —';
    return;
  }

  metricSwaps.textContent = `${res.swaps}`;
  metricTower.textContent = `${res.primeTowerHeightMm.toFixed(1)} mm`;
  metricPurge.textContent = `${res.purgeWasteGrams.toFixed(1)} g`;
  metricOverhang.textContent = `${res.overhangPct.toFixed(1)}%`;
  metricLayers.textContent = `${res.layerCount}`;
  metricBed.textContent = `${res.bedArea.toFixed(0)} mm²`;
  metricHeight.textContent = `${res.heightMm.toFixed(1)} mm`;
}

function updateHotspotInspector(res) {
  if (!res || !res.layerMasks || res.layerCount === 0) {
    hotspotSlider.disabled = true;
    hotspotReadout.textContent = 'Z: —';
    hotspotLayerInfo.textContent = 'Load a model to inspect per-layer active filaments.';
    return;
  }

  hotspotSlider.disabled = false;
  hotspotSlider.min = '1';
  hotspotSlider.max = String(res.layerCount);
  if (Number(hotspotSlider.value) > res.layerCount || hotspotSlider.value === '100') {
    hotspotSlider.value = String(res.layerCount);
  }

  drawHotspotHeatmap(res.layerMasks, Number(hotspotSlider.value));
  updateHotspotLayerReadout();
}

function drawHotspotHeatmap(layerMasks, currentLayer) {
  const ctx = hotspotHeatmap.getContext('2d');
  const w = hotspotHeatmap.width;
  const h = hotspotHeatmap.height;
  ctx.clearRect(0, 0, w, h);

  const count = layerMasks.length;
  if (count === 0) return;

  for (let x = 0; x < w; x++) {
    const k = Math.min(count - 1, Math.floor((x / w) * count));
    const active = popcount32(layerMasks[k]);
    if (active <= 1) {
      ctx.fillStyle = '#1f6feb';
    } else if (active === 2) {
      ctx.fillStyle = '#d29922';
    } else {
      ctx.fillStyle = '#f85149';
    }
    ctx.fillRect(x, 0, 1, h);
  }

  // Draw current layer indicator line
  const markerX = Math.max(0, Math.min(w - 2, ((currentLayer - 1) / Math.max(1, count - 1)) * w));
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(markerX, 0, 2, h);
}

function updateHotspotLayerReadout() {
  const res = state.lastEval;
  if (!res || !res.layerMasks) return;

  const layer = Math.max(1, Math.min(res.layerCount, Number(hotspotSlider.value)));
  const zHeight = layer * LAYER_HEIGHT;
  hotspotReadout.textContent = `Z: ${zHeight.toFixed(1)} mm`;

  viewport.setZClip(hotspotEnable.checked, zHeight);
  drawHotspotHeatmap(res.layerMasks, layer);

  const mask = res.layerMasks[layer - 1] || 0;
  const slots = [];
  for (let bit = 0; bit < 32; bit++) {
    if ((mask & (1 << bit)) !== 0) slots.push(bit + 1);
  }

  const swatches = slots
    .map((slot) => {
      const hex = state.palette[(slot - 1) % state.palette.length];
      return `<span class="swatch-dot" style="background:${hex}" title="Slot ${slot}"></span>S${slot}`;
    })
    .join(' ');

  const swapText =
    slots.length > 1
      ? `<strong style="color:#f97316">${slots.length - 1} swap(s)</strong>`
      : 'Single color';

  hotspotLayerInfo.innerHTML = `Layer ${layer}/${res.layerCount} • ${swapText} • ${swatches || 'Empty'}`;
}

// Render Filament Palette (click chip to activate slot, click color square to customize hex)
function renderPalette() {
  filamentPaletteEl.innerHTML = '';
  state.palette.forEach((hex, idx) => {
    const slot = idx + 1;
    const chip = document.createElement('div');
    chip.className = `filament-chip ${state.activeFilamentSlot === slot ? 'active' : ''}`;
    chip.title = `Select Slot ${slot} (${hex})`;

    const picker = document.createElement('input');
    picker.type = 'color';
    picker.className = 'filament-color-picker';
    picker.value = hex;
    picker.title = `Change Slot ${slot} color`;
    picker.addEventListener('click', (e) => e.stopPropagation());
    picker.addEventListener('input', () => {
      state.palette[idx] = picker.value;
      refreshMeshColorsFromPalette();
      renderPartRegions();
      updateHotspotLayerReadout();
    });

    const label = document.createElement('span');
    label.textContent = `Slot ${slot}`;

    chip.append(picker, label);
    chip.addEventListener('click', () => {
      state.activeFilamentSlot = slot;
      renderPalette();
    });

    filamentPaletteEl.appendChild(chip);
  });

  btnAddSlot.disabled = state.palette.length >= DEFAULT_FILAMENT_PALETTE.length;
}

function refreshMeshColorsFromPalette() {
  for (const root of state.objects) {
    root.traverse((c) => {
      if (c.isMesh && c.userData?.triangleFilamentIds) {
        applyTriangleFilamentColors(c.geometry, c.userData.triangleFilamentIds, state.palette);
      }
    });
  }
}

function setPaintToolMode(mode) {
  state.paintToolMode = mode;
  const active = mode !== 'none';
  viewport.setPaintMode(active);
  btnStlPaint.classList.toggle('active', mode === 'angle');
  btnRegionPaint.classList.toggle('active', mode === 'region');
  paintHint.classList.toggle('hidden', !active);

  if (mode === 'angle') {
    paintHint.textContent = `Bucket (<15°): Click any face to flood-fill adjacent coplanar surfaces with Slot ${state.activeFilamentSlot}.`;
  } else if (mode === 'region') {
    paintHint.textContent = `Recolor Region: Click any colored region on the model to switch it to Slot ${state.activeFilamentSlot}.`;
  }
}

function updateStlToolsVisibility(selectedObj) {
  renderPartRegions(selectedObj || state.objects[0] || null);
}

/**
 * Lists each sub-mesh / filament color region on the selected object so the user
 * can reassign specific parts or color regions directly to another filament slot.
 */
function renderPartRegions(targetObj = viewport.selectedObject || state.objects[0] || null) {
  if (!targetObj) {
    partRegionsWrap.classList.add('hidden');
    partRegionsEl.innerHTML = '';
    return;
  }

  const meshes = [];
  targetObj.traverse((c) => {
    if (c.isMesh && c.geometry?.attributes?.position) {
      meshes.push(c);
    }
  });

  if (meshes.length === 0) {
    partRegionsWrap.classList.add('hidden');
    partRegionsEl.innerHTML = '';
    return;
  }

  partRegionsEl.innerHTML = '';
  const multiMesh = meshes.length > 1;

  meshes.forEach((mesh, meshIdx) => {
    const triCount = Math.floor(mesh.geometry.attributes.position.count / 3);
    const parts = ensureMeshParts(mesh);

    for (const part of parts) {
      const li = document.createElement('li');
      li.className = 'part-region-row';

      const slot = part.slot || 1;
      const hex = state.palette[(slot - 1) % state.palette.length];
      const triPct = Math.round((part.triCount / Math.max(1, triCount)) * 100);
      const partPrefix = multiMesh ? `${mesh.name || `Sub-part ${meshIdx + 1}`} • ` : '';
      const displayName = `${partPrefix}${part.name} (${triPct}%)`;

      const labelWrap = document.createElement('span');
      labelWrap.className = 'part-region-label';
      labelWrap.innerHTML = `<span class="swatch-dot" style="background:${hex}"></span><span class="part-region-name" title="${displayName}">${displayName}</span>`;

      const select = document.createElement('select');
      select.className = 'part-region-select';
      select.title = `Assign filament color for ${part.name}`;
      state.palette.forEach((_, idx) => {
        const optSlot = idx + 1;
        const opt = document.createElement('option');
        opt.value = String(optSlot);
        opt.textContent = `Slot ${optSlot}`;
        if (optSlot === slot) opt.selected = true;
        select.appendChild(opt);
      });

      select.addEventListener('change', () => {
        const toSlot = parseInt(select.value, 10) || 1;
        assignPartSlot(mesh, part.id, toSlot, state.palette);
        state.activePresetId = null;
        renderPresets();
        renderPartRegions(targetObj);
        runLiveEvaluation();
      });

      li.append(labelWrap, select);
      partRegionsEl.appendChild(li);
    }
  });

  partRegionsWrap.classList.toggle('hidden', partRegionsEl.children.length === 0);
}

function handlePaintHit(hit) {
  const mesh = hit.object;
  if (!mesh || !mesh.isMesh || typeof hit.faceIndex !== 'number') return;

  if (state.paintToolMode === 'region') {
    floodFillPaintBySlot(mesh, hit.faceIndex, state.activeFilamentSlot, state.palette);
  } else {
    floodFillPaintByAngle(mesh, hit.faceIndex, state.activeFilamentSlot, state.palette, 15);
  }

  state.activePresetId = null;
  renderPresets();
  renderPartRegions();
  runLiveEvaluation();
}

function renderObjectList() {
  objectCountEl.textContent = String(state.objects.length);
  if (state.objects.length === 0) {
    objectListEl.innerHTML = '<li class="empty-hint">No objects on build plate.</li>';
    return;
  }

  objectListEl.innerHTML = '';
  for (const obj of state.objects) {
    const li = document.createElement('li');
    li.className = `object-item ${viewport.selectedObject === obj ? 'active' : ''}`;

    const box = new THREE.Box3().setFromObject(obj);
    const s = new THREE.Vector3();
    box.getSize(s);

    const nameSpan = document.createElement('span');
    nameSpan.className = 'object-name';
    nameSpan.textContent = obj.name || 'Object';
    nameSpan.title = obj.name || 'Object';

    const rightWrap = document.createElement('span');
    rightWrap.className = 'object-right';

    const metaSpan = document.createElement('span');
    metaSpan.className = 'object-meta';
    metaSpan.textContent = `${s.x.toFixed(0)}×${s.y.toFixed(0)}×${s.z.toFixed(0)} mm`;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'object-remove-btn';
    removeBtn.textContent = '×';
    removeBtn.title = `Remove ${obj.name || 'Object'}`;
    removeBtn.setAttribute('aria-label', `Remove ${obj.name || 'Object'}`);
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeObject(obj);
    });

    rightWrap.append(metaSpan, removeBtn);
    li.append(nameSpan, rightWrap);
    li.addEventListener('click', () => viewport.selectObject(obj));
    objectListEl.appendChild(li);
  }
}

function updateActionButtons() {
  const hasModels = state.objects.length > 0;
  btnOptimize.disabled = !hasModels;
  btnAutoArrange.disabled = !hasModels;
  btnExport3mf.disabled = !hasModels;
  btnExportStl.disabled = !hasModels;
  btnStlPaint.disabled = !hasModels;
  btnRegionPaint.disabled = !hasModels;
  btnStlSplit.disabled = !hasModels;
}

function removeObject(obj) {
  const idx = state.objects.indexOf(obj);
  if (idx === -1) return;

  state.objects.splice(idx, 1);
  viewport.removeModelObject(obj);

  state.presets = [];
  state.perPartResults = [];
  state.activePresetId = null;

  if (state.objects.length === 0) {
    state.archiveContext = null;
    setPaintToolMode('none');
    hotspotEnable.checked = false;
    viewport.setZClip(false, 0);
  }

  updateActionButtons();
  renderObjectList();
  renderPresets();
  updateStlToolsVisibility(viewport.selectedObject);
  runLiveEvaluation();
}

function renderPresets() {
  if (state.optMode === 'per-part' && state.perPartResults.length > 0) {
    const presetDefs = [
      { id: 'min-waste', label: 'Minimum Filament Waste' },
      { id: 'balanced', label: 'Balanced' },
      { id: 'zero-support', label: 'Zero-Support / Best Surface' },
    ];

    presetList.innerHTML = '';
    for (const def of presetDefs) {
      let totalSwaps = 0;
      let maxTower = 0;
      let totalOverhang = 0;
      for (const partRes of state.perPartResults) {
        const p = partRes.presets.find((x) => x.id === def.id);
        if (p) {
          totalSwaps += p.swaps;
          maxTower = Math.max(maxTower, p.primeTowerHeightMm);
          totalOverhang += p.overhangArea;
        }
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `preset-card ${state.activePresetId === def.id ? 'active' : ''}`;
      btn.innerHTML = `
        <div class="preset-title-row">
          <span>${def.label}</span>
          <span class="pill">Per-Part + Arrange</span>
        </div>
        <div class="preset-stats">
          <span>Σ Swaps: ${totalSwaps}</span>
          <span>Tower: ${maxTower.toFixed(1)}mm</span>
          <span>Overhang: ${totalOverhang.toFixed(0)}mm²</span>
        </div>
      `;
      btn.addEventListener('click', () => applyPerPartPreset(def.id));
      presetList.appendChild(btn);
    }
    return;
  }

  if (state.presets.length === 0) {
    presetList.innerHTML =
      '<p class="empty-hint">Run optimization to compute Pareto-optimal orientations (Minimum Waste, Balanced, Zero-Support).</p>';
    return;
  }

  presetList.innerHTML = '';
  for (const preset of state.presets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `preset-card ${state.activePresetId === preset.id ? 'active' : ''}`;
    btn.innerHTML = `
      <div class="preset-title-row">
        <span>${preset.label}</span>
        <span class="pill">${preset.source}</span>
      </div>
      <div class="preset-stats">
        <span>Swaps: ${preset.swaps}</span>
        <span>Tower: ${preset.primeTowerHeightMm.toFixed(1)}mm</span>
        <span>Overhang: ${preset.overhangPct.toFixed(1)}%</span>
      </div>
    `;
    btn.addEventListener('click', () => applyAssemblyPreset(preset));
    presetList.appendChild(btn);
  }
}

function rot3x3ToMatrix4(r) {
  return new THREE.Matrix4().set(
    r[0], r[1], r[2], 0,
    r[3], r[4], r[5], 0,
    r[6], r[7], r[8], 0,
    0, 0, 0, 1
  );
}

function applyAssemblyPreset(preset) {
  if (state.objects.length === 0) return;

  const rotMat = rot3x3ToMatrix4(preset.rot3x3);
  const rotQuat = new THREE.Quaternion().setFromRotationMatrix(rotMat);

  // Rotate all objects around the assembly centroid
  const assemblyBox = new THREE.Box3().setFromObject(viewport.modelsRoot);
  const pivot = assemblyBox.getCenter(new THREE.Vector3());

  for (const obj of state.objects) {
    obj.updateWorldMatrix(true, true);
    const offset = obj.position.clone().sub(pivot).applyQuaternion(rotQuat);
    obj.position.copy(pivot).add(offset);
    obj.quaternion.premultiply(rotQuat);
    obj.updateWorldMatrix(true, true);
  }

  viewport.dropAllToBed();
  state.activePresetId = preset.id;
  renderPresets();
  renderObjectList();
  runLiveEvaluation();
}

function applyPerPartPreset(presetId) {
  for (const partRes of state.perPartResults) {
    const obj = state.objects.find((o) => o.uuid === partRes.objectUuid);
    const preset = partRes.presets.find((p) => p.id === presetId);
    if (!obj || !preset) continue;

    const rotMat = rot3x3ToMatrix4(preset.rot3x3);
    const rotQuat = new THREE.Quaternion().setFromRotationMatrix(rotMat);
    obj.quaternion.premultiply(rotQuat);
    obj.updateWorldMatrix(true, true);
  }

  autoArrangeObjectsOnBed(state.objects, 10);
  viewport.updateDynamicEnvironment();
  viewport.frameAll();

  state.activePresetId = presetId;
  renderPresets();
  renderObjectList();
  runLiveEvaluation();
}

function startOptimization() {
  if (state.objects.length === 0) return;

  if (!state.worker) {
    state.worker = new Worker(new URL('./optimizer/orientationWorker.js', import.meta.url), {
      type: 'module',
    });
    state.worker.onmessage = handleWorkerMessage;
  }

  const jobId = ++state.workerJobId;
  optProgressWrap.classList.remove('hidden');
  optProgressFill.style.width = '5%';
  optProgressText.textContent = 'Generating candidate orientations...';
  btnOptimize.disabled = true;

  if (state.optMode === 'per-part') {
    const parts = state.objects.map((o) => extractObjectLocalData(o));
    const transfers = parts.flatMap((p) => [p.positions.buffer, p.filamentIds.buffer]);
    state.worker.postMessage(
      { jobId, mode: 'per-part', parts, layerHeight: LAYER_HEIGHT },
      transfers
    );
  } else {
    const assembly = extractWorldMeshData(state.objects);
    state.worker.postMessage(
      {
        jobId,
        mode: 'assembly',
        parts: [{ positions: assembly.positions, filamentIds: assembly.filamentIds }],
        layerHeight: LAYER_HEIGHT,
      },
      [assembly.positions.buffer, assembly.filamentIds.buffer]
    );
  }
}

function handleWorkerMessage(event) {
  const msg = event.data;
  if (msg.jobId !== state.workerJobId) return;

  if (msg.type === 'progress') {
    const pct = Math.round(msg.progress * 100);
    optProgressFill.style.width = `${pct}%`;
    optProgressText.textContent = `Sweeping 0.2mm Z-slabs... ${pct}%`;
    return;
  }

  btnOptimize.disabled = false;
  optProgressWrap.classList.add('hidden');

  if (msg.type === 'error') {
    alert(`Optimization error: ${msg.message}`);
    return;
  }

  if (msg.mode === 'per-part') {
    state.perPartResults = msg.perPartResults;
    state.presets = [];
    renderPresets();
    if (msg.perPartResults[0]?.presets[0]) {
      applyPerPartPreset('min-waste');
    }
  } else {
    state.presets = msg.presets;
    state.perPartResults = [];
    renderPresets();
    if (msg.presets[0]) {
      applyAssemblyPreset(msg.presets[0]);
    }
  }
}

async function loadFiles(fileList) {
  const files = Array.from(fileList);
  if (files.length === 0) return;

  viewport.clearModels();
  state.objects = [];
  state.presets = [];
  state.perPartResults = [];
  state.activePresetId = null;
  state.archiveContext = null;
  setPaintToolMode('none');

  for (const file of files) {
    const buf = await file.arrayBuffer();
    const lower = file.name.toLowerCase();
    let loaded;
    if (lower.endsWith('.3mf')) {
      loaded = await loadThreeMF(buf, file.name);
      state.archiveContext = loaded.archiveContext;
    } else if (lower.endsWith('.stl')) {
      loaded = loadSTL(buf, file.name, state.palette);
    } else {
      continue;
    }

    if (loaded.palette.length > 0) {
      state.palette = loaded.palette;
    }
    state.objects.push(...loaded.objects);
  }

  if (state.objects.length > 0) {
    viewport.addModelObjects(state.objects);
    viewport.dropAllToBed();
  }

  updateActionButtons();

  renderPalette();
  renderObjectList();
  renderPresets();
  updateStlToolsVisibility(viewport.selectedObject);
  runLiveEvaluation();
}

async function loadBufferAsFile(buffer, fileName) {
  const fakeFile = {
    name: fileName,
    arrayBuffer: async () => buffer,
  };
  await loadFiles([fakeFile]);
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// --- Event Wiring ---
fileInput.addEventListener('change', async (e) => {
  if (e.target.files?.length) {
    await loadFiles(e.target.files);
    e.target.value = '';
  }
});

// Drag and drop on viewport
const viewportWrap = document.getElementById('viewport-wrap');
viewportWrap.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropOverlay.classList.remove('hidden');
});
viewportWrap.addEventListener('dragleave', () => {
  dropOverlay.classList.add('hidden');
});
viewportWrap.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropOverlay.classList.add('hidden');
  if (e.dataTransfer?.files?.length) {
    await loadFiles(e.dataTransfer.files);
  }
});

// Sample menu
btnSampleMenu.addEventListener('click', () => {
  sampleMenu.classList.toggle('hidden');
});
document.addEventListener('click', (e) => {
  if (!btnSampleMenu.contains(e.target) && !sampleMenu.contains(e.target)) {
    sampleMenu.classList.add('hidden');
  }
});
sampleMenu.querySelectorAll('button[data-sample]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    sampleMenu.classList.add('hidden');
    const { buffer, fileName } = await generateSampleFile(btn.dataset.sample);
    await loadBufferAsFile(buffer, fileName);
  });
});

// Gizmo controls
function setGizmoMode(mode) {
  setPaintToolMode('none');

  viewport.setTransformMode(mode);
  btnRotate.classList.toggle('active', mode === 'rotate');
  btnTranslate.classList.toggle('active', mode === 'translate');
}

btnRotate.addEventListener('click', () => setGizmoMode('rotate'));
btnTranslate.addEventListener('click', () => setGizmoMode('translate'));

btnSnap.addEventListener('click', () => {
  const next = !viewport.snapEnabled;
  viewport.setRotationSnap(next);
  btnSnap.classList.toggle('active', next);
  btnSnap.textContent = `15° Snap: ${next ? 'ON' : 'OFF'}`;
});

btnDropBed.addEventListener('click', () => {
  if (viewport.selectedObject) {
    viewport.dropObjectToBed(viewport.selectedObject, true);
  } else {
    viewport.dropAllToBed();
  }
  runLiveEvaluation();
});

// View presets
document.querySelectorAll('button[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => viewport.setViewPreset(btn.dataset.view));
});

// Keyboard shortcuts
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  const k = e.key.toLowerCase();
  if (k === 'r') setGizmoMode('rotate');
  else if (k === 'g') setGizmoMode('translate');
  else if (k === 'f') viewport.frameAll();
});

// Optimizer Mode Toggle & Actions
optModeToggle.querySelectorAll('button').forEach((btn) => {
  btn.addEventListener('click', () => {
    optModeToggle.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.optMode = btn.dataset.optMode;
    renderPresets();
  });
});

btnOptimize.addEventListener('click', startOptimization);

btnAutoArrange.addEventListener('click', () => {
  if (state.objects.length === 0) return;
  autoArrangeObjectsOnBed(state.objects, 10);
  viewport.updateDynamicEnvironment();
  viewport.frameAll();
  renderObjectList();
  runLiveEvaluation();
});

// Hotspot Inspector
hotspotEnable.addEventListener('change', updateHotspotLayerReadout);
hotspotSlider.addEventListener('input', updateHotspotLayerReadout);

// Filament & Part Painting Tools
btnAddSlot.addEventListener('click', () => {
  if (state.palette.length >= DEFAULT_FILAMENT_PALETTE.length) return;
  const nextHex = DEFAULT_FILAMENT_PALETTE[state.palette.length];
  state.palette.push(nextHex);
  state.activeFilamentSlot = state.palette.length;
  renderPalette();
  renderPartRegions();
});

btnStlSplit.addEventListener('click', () => {
  const target = viewport.selectedObject || state.objects[0];
  if (!target) return;
  target.traverse((c) => {
    if (c.isMesh) {
      const { shellCount } = splitDisjointShells(c, state.palette);
      c.userData.paintDirty = true;
      if (shellCount > state.palette.length) {
        state.palette = DEFAULT_FILAMENT_PALETTE.slice(0, Math.min(8, shellCount));
        splitDisjointShells(c, state.palette);
        renderPalette();
      }
    }
  });
  state.activePresetId = null;
  renderPresets();
  renderPartRegions(target);
  runLiveEvaluation();
});

btnStlPaint.addEventListener('click', () => {
  setPaintToolMode(state.paintToolMode === 'angle' ? 'none' : 'angle');
});

btnRegionPaint.addEventListener('click', () => {
  setPaintToolMode(state.paintToolMode === 'region' ? 'none' : 'region');
});

// Export Buttons
btnExport3mf.addEventListener('click', async () => {
  if (state.objects.length === 0) return;
  const blob = await exportToThreeMF(state.objects, state.palette, state.archiveContext);
  const baseName =
    state.archiveContext?.fileName?.replace(/\.3mf$/i, '') ||
    state.objects[0]?.name ||
    'optimized-model';
  triggerDownload(blob, `${baseName}-optimized.3mf`);
});

btnExportStl.addEventListener('click', () => {
  if (state.objects.length === 0) return;
  const blob = exportToBinarySTL(state.objects);
  const baseName = state.objects[0]?.name || 'optimized-model';
  triggerDownload(blob, `${baseName}-optimized.stl`);
});

// Initialize default palette and load initial sample model so user sees immediate live experience
renderPalette();
generateSampleFile('bracket').then(({ buffer, fileName }) =>
  loadBufferAsFile(buffer, fileName)
);
