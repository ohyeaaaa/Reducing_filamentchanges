import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';

// Operate natively in 3D-printing Z-up coordinates (XY = build plate at Z = 0, +Z = up)
THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

/**
 * Manages the Z-up Three.js 3D viewport, dynamically scaling Z=0 ground plane,
 * OrbitControls, TransformControls (rotate with 15° snap / XY ground-plane translate),
 * Drop-to-Bed, Z-axis clipping/hotspot visualizer, and raycaster selection/painting.
 */
export class ViewportManager {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks; // { onSelect, onTransformChange, onPaintHit, onGridResize }

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#0b0e14');

    const width = canvas.clientWidth || 800;
    const height = canvas.clientHeight || 600;

    this.camera = new THREE.PerspectiveCamera(45, width / height, 0.5, 20000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(160, -180, 140);

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    this.renderer.localClippingEnabled = true;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    // Z-Axis Hotspot Clipping Plane (clips geometry above zClipHeight)
    this.clipPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 1e9);
    this.clipEnabled = false;
    this.clipZ = 1e9;

    // Lighting
    this._setupLights();

    // Dynamic Unconstrained Z=0 Ground Plane & Grid
    this.gridGroup = new THREE.Group();
    this.gridGroup.name = '__ground_grid__';
    this.scene.add(this.gridGroup);
    this.currentGridSize = 0;
    this._rebuildGroundGrid(300);

    // Hotspot Z-slice visual ring/plane
    this._setupHotspotSlicePlane();

    // Model Container
    this.modelsRoot = new THREE.Group();
    this.modelsRoot.name = '__models_root__';
    this.scene.add(this.modelsRoot);

    // Controls
    this.orbit = new OrbitControls(this.camera, this.renderer.domElement);
    this.orbit.enableDamping = true;
    this.orbit.dampingFactor = 0.08;
    this.orbit.target.set(0, 0, 20);

    this.transformControls = new TransformControls(this.camera, this.renderer.domElement);
    this.transformControls.setMode('rotate');
    this.snapEnabled = true;
    this.transformControls.setRotationSnap(THREE.MathUtils.degToRad(15));
    this.transformControls.setSize(0.85);
    this.scene.add(this.transformControls.getHelper());

    this.transformControls.addEventListener('dragging-changed', (event) => {
      this.orbit.enabled = !event.value;
      if (!event.value && this.selectedObject) {
        // Keep object resting cleanly on Z=0 after rotation or translation
        if (this.transformControls.getMode() === 'translate') {
          this.dropObjectToBed(this.selectedObject, false);
        }
        this.callbacks.onTransformCommit?.(this.selectedObject);
      }
    });

    this.transformControls.addEventListener('objectChange', () => {
      if (!this.selectedObject) return;
      if (this.transformControls.getMode() === 'translate') {
        // Lock translation strictly to XY ground plane (keep minZ = 0)
        this.dropObjectToBed(this.selectedObject, false);
      }
      this.updateDynamicEnvironment();
      this.callbacks.onTransformChange?.(this.selectedObject);
    });

    // Raycaster for selection & STL bucket painting
    this.raycaster = new THREE.Raycaster();
    this.pointerDownPos = new THREE.Vector2();
    this.paintMode = false;
    this.selectedObject = null;

    this._bindEvents();
    this._animate();
  }

  _setupLights() {
    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 1.15);
    hemi.position.set(0, 0, 500);
    this.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xffffff, 1.55);
    key.position.set(180, -220, 320);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.bias = -0.0005;
    this.scene.add(key);
    this.keyLight = key;

    const rim = new THREE.DirectionalLight(0x93c5fd, 0.65);
    rim.position.set(-200, 200, 160);
    this.scene.add(rim);
  }

  _rebuildGroundGrid(size) {
    if (Math.abs(size - this.currentGridSize) < 1) return;
    this.currentGridSize = size;

    while (this.gridGroup.children.length > 0) {
      const child = this.gridGroup.children.pop();
      child.geometry?.dispose();
      child.material?.dispose();
    }

    // Subtle matte Z=0 ground plane
    const planeGeo = new THREE.PlaneGeometry(size, size);
    const planeMat = new THREE.MeshStandardMaterial({
      color: 0x0f141c,
      roughness: 0.95,
      metalness: 0.05,
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
    });
    const plane = new THREE.Mesh(planeGeo, planeMat);
    plane.position.z = -0.02;
    plane.receiveShadow = true;
    this.gridGroup.add(plane);

    // Three.js GridHelper lies in XZ by default; rotate +90deg around X to lie in XY (Z=0)
    const divisions = Math.min(80, Math.max(20, Math.round(size / 20)));
    const grid = new THREE.GridHelper(size, divisions, 0x3b82f6, 0x243042);
    grid.rotation.x = Math.PI / 2;
    grid.position.z = 0;
    this.gridGroup.add(grid);

    // Origin XY axes helper
    const axisLen = Math.max(25, size * 0.08);
    const axes = new THREE.AxesHelper(axisLen);
    axes.position.z = 0.05;
    this.gridGroup.add(axes);

    this.callbacks.onGridResize?.(size);
  }

  _setupHotspotSlicePlane() {
    const geo = new THREE.PlaneGeometry(1, 1);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xf97316,
      transparent: true,
      opacity: 0.18,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.sliceOverlay = new THREE.Mesh(geo, mat);
    this.sliceOverlay.visible = false;
    this.scene.add(this.sliceOverlay);
  }

  _bindEvents() {
    const dom = this.renderer.domElement;

    this._onPointerDown = (e) => {
      this.pointerDownPos.set(e.clientX, e.clientY);
    };

    this._onPointerUp = (e) => {
      const dx = e.clientX - this.pointerDownPos.x;
      const dy = e.clientY - this.pointerDownPos.y;
      if (Math.hypot(dx, dy) > 4) return; // Ignore orbit/gizmo drags
      if (this.transformControls.dragging) return;

      const rect = dom.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1
      );
      this.raycaster.setFromCamera(ndc, this.camera);
      const hits = this.raycaster.intersectObjects(this.modelsRoot.children, true);

      if (hits.length > 0) {
        const hit = hits[0];
        if (this.paintMode) {
          this.callbacks.onPaintHit?.(hit);
          return;
        }
        const topObj = this._findTopLevelObject(hit.object);
        if (topObj) {
          this.selectObject(topObj);
        }
      }
    };

    this._onResize = () => {
      const parent = this.canvas.parentElement;
      if (!parent) return;
      const w = parent.clientWidth;
      const h = parent.clientHeight;
      if (w === 0 || h === 0) return;
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h, false);
    };

    dom.addEventListener('pointerdown', this._onPointerDown);
    dom.addEventListener('pointerup', this._onPointerUp);
    window.addEventListener('resize', this._onResize);
    this.resizeObserver = new ResizeObserver(() => this._onResize());
    if (this.canvas.parentElement) {
      this.resizeObserver.observe(this.canvas.parentElement);
    }
  }

  _findTopLevelObject(obj) {
    let cur = obj;
    while (cur && cur.parent && cur.parent !== this.modelsRoot) {
      cur = cur.parent;
    }
    return cur && cur.parent === this.modelsRoot ? cur : null;
  }

  setPaintMode(enabled) {
    this.paintMode = enabled;
    this.canvas.style.cursor = enabled ? 'crosshair' : 'default';
    if (enabled) {
      this.transformControls.detach();
    } else if (this.selectedObject) {
      this.transformControls.attach(this.selectedObject);
    }
  }

  setTransformMode(mode) {
    this.transformControls.setMode(mode);
    if (mode === 'translate') {
      // Constrain move gizmo to XY ground plane
      this.transformControls.showX = true;
      this.transformControls.showY = true;
      this.transformControls.showZ = false;
    } else {
      this.transformControls.showX = true;
      this.transformControls.showY = true;
      this.transformControls.showZ = true;
    }
  }

  setRotationSnap(enabled) {
    this.snapEnabled = enabled;
    this.transformControls.setRotationSnap(enabled ? THREE.MathUtils.degToRad(15) : null);
  }

  selectObject(obj) {
    this.selectedObject = obj;
    if (obj && !this.paintMode) {
      this.transformControls.attach(obj);
    } else {
      this.transformControls.detach();
    }
    this.callbacks.onSelect?.(obj);
  }

  clearModels() {
    this.transformControls.detach();
    this.selectedObject = null;
    while (this.modelsRoot.children.length > 0) {
      const obj = this.modelsRoot.children.pop();
      obj.traverse((c) => {
        if (c.isMesh) {
          c.geometry?.dispose();
          if (Array.isArray(c.material)) c.material.forEach((m) => m.dispose());
          else c.material?.dispose();
        }
      });
    }
    this._rebuildGroundGrid(300);
  }

  /**
   * Removes a single top-level model object from the scene, disposes its
   * geometries/materials, updates selection, and rescales the ground grid.
   */
  removeModelObject(obj) {
    if (!obj) return;
    const wasSelected = this.selectedObject === obj;
    if (wasSelected) {
      this.transformControls.detach();
      this.selectedObject = null;
    }

    this.modelsRoot.remove(obj);
    obj.traverse((c) => {
      if (c.isMesh) {
        c.geometry?.dispose();
        if (Array.isArray(c.material)) c.material.forEach((m) => m.dispose());
        else c.material?.dispose();
      }
    });

    this.updateDynamicEnvironment();
    if (wasSelected) {
      this.selectObject(this.modelsRoot.children[0] || null);
    }
  }

  addModelObjects(objects) {
    for (const obj of objects) {
      this._applyClipMaterialSettings(obj);
      this.modelsRoot.add(obj);
    }
    this.updateDynamicEnvironment();
    if (objects.length > 0) {
      this.selectObject(objects[0]);
    }
    this.frameAll();
  }

  _applyClipMaterialSettings(root) {
    root.traverse((c) => {
      if (c.isMesh && c.material) {
        c.castShadow = true;
        c.receiveShadow = true;
        c.material.clippingPlanes = this.clipEnabled ? [this.clipPlane] : [];
        c.material.clipShadows = true;
        c.material.needsUpdate = true;
      }
    });
  }

  /**
   * Computes world-space bounding box of an object and shifts it along Z
   * so its lowest vertex sits flush at Z = 0.
   */
  dropObjectToBed(obj, notify = true) {
    if (!obj) return 0;
    obj.updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(obj);
    if (box.isEmpty()) return 0;
    const shiftZ = -box.min.z;
    obj.position.z += shiftZ;
    obj.updateWorldMatrix(true, true);
    this.updateDynamicEnvironment();
    if (notify) {
      this.callbacks.onTransformChange?.(obj);
      this.callbacks.onTransformCommit?.(obj);
    }
    return shiftZ;
  }

  dropAllToBed() {
    for (const child of this.modelsRoot.children) {
      this.dropObjectToBed(child, false);
    }
    this.updateDynamicEnvironment();
    if (this.selectedObject) {
      this.callbacks.onTransformChange?.(this.selectedObject);
    }
  }

  /**
   * Dynamically scales the Z=0 ground grid, shadow frustum, and camera far plane
   * to accommodate any loaded model dimensions without fixed volume limits.
   */
  updateDynamicEnvironment() {
    const box = new THREE.Box3().setFromObject(this.modelsRoot);
    if (box.isEmpty()) {
      this._rebuildGroundGrid(300);
      return null;
    }

    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    const maxExtent = Math.max(
      Math.abs(box.min.x),
      Math.abs(box.max.x),
      Math.abs(box.min.y),
      Math.abs(box.max.y),
      size.x,
      size.y,
      size.z,
      60
    );

    // Pick a clean grid size >= 2.8x max extent
    const rawGrid = maxExtent * 2.8;
    const step = rawGrid > 1000 ? 500 : rawGrid > 300 ? 100 : 50;
    const snappedGrid = Math.ceil(rawGrid / step) * step;
    this._rebuildGroundGrid(Math.max(200, snappedGrid));

    // Adapt camera frustum near/far to model scale
    const diag = size.length();
    this.camera.near = Math.max(0.1, diag * 0.002);
    this.camera.far = Math.max(5000, diag * 40);
    this.camera.updateProjectionMatrix();

    // Adapt shadow camera bounds
    const shadowHalf = Math.max(120, maxExtent * 1.4);
    const cam = this.keyLight.shadow.camera;
    cam.left = -shadowHalf;
    cam.right = shadowHalf;
    cam.top = shadowHalf;
    cam.bottom = -shadowHalf;
    cam.far = Math.max(1000, diag * 8);
    cam.updateProjectionMatrix();

    // Update slice overlay size
    this.sliceOverlay.scale.set(snappedGrid * 0.65, snappedGrid * 0.65, 1);
    this.sliceOverlay.position.set(center.x, center.y, this.clipZ);

    return { box, size, center };
  }

  frameAll() {
    const env = this.updateDynamicEnvironment();
    if (!env) {
      this.setViewPreset('iso');
      return;
    }
    const { size, center } = env;
    const diag = Math.max(size.length(), 40);
    const dist = diag * 1.45;
    this.orbit.target.copy(center);
    this.camera.position.set(
      center.x + dist * 0.72,
      center.y - dist * 0.82,
      center.z + dist * 0.58
    );
    this.orbit.update();
  }

  setViewPreset(preset) {
    if (preset === 'frame') {
      this.frameAll();
      return;
    }
    const box = new THREE.Box3().setFromObject(this.modelsRoot);
    const center = box.isEmpty() ? new THREE.Vector3(0, 0, 20) : box.getCenter(new THREE.Vector3());
    const size = box.isEmpty() ? new THREE.Vector3(80, 80, 60) : box.getSize(new THREE.Vector3());
    const dist = Math.max(size.length(), 60) * 1.5;

    this.orbit.target.copy(center);
    if (preset === 'top') {
      this.camera.position.set(center.x, center.y - 0.01, center.z + dist);
    } else if (preset === 'front') {
      this.camera.position.set(center.x, center.y - dist, center.z + size.z * 0.15);
    } else {
      // iso
      this.camera.position.set(
        center.x + dist * 0.72,
        center.y - dist * 0.82,
        center.z + dist * 0.58
      );
    }
    this.orbit.update();
  }

  setZClip(enabled, zHeight) {
    this.clipEnabled = enabled;
    this.clipZ = zHeight;
    this.clipPlane.constant = zHeight;
    this.sliceOverlay.visible = enabled;
    this.sliceOverlay.position.z = zHeight;

    this.modelsRoot.traverse((c) => {
      if (c.isMesh && c.material) {
        c.material.clippingPlanes = enabled ? [this.clipPlane] : [];
        c.material.needsUpdate = true;
      }
    });
  }

  _animate() {
    this._raf = requestAnimationFrame(() => this._animate());
    this.orbit.update();
    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    cancelAnimationFrame(this._raf);
    this.resizeObserver?.disconnect();
    this.renderer.domElement.removeEventListener('pointerdown', this._onPointerDown);
    this.renderer.domElement.removeEventListener('pointerup', this._onPointerUp);
    window.removeEventListener('resize', this._onResize);
    this.renderer.dispose();
  }
}
