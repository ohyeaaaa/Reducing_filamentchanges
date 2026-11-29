import { describe, it, expect } from 'vitest';
import * as THREE from 'three';

import {
  precomputeTriangleStats,
  evaluateZSlabOrientation,
} from '../src/optimizer/zSlabEvaluator.js';
import { generateCandidateOrientations } from '../src/optimizer/candidates.js';
import { selectParetoPresets } from '../src/optimizer/orientationWorker.js';
import { autoArrangeObjectsOnBed } from '../src/optimizer/autoArrange.js';

function makeColoredBoxData(wx, wy, wz) {
  // Build a non-indexed box with front face colored slot 2, rest slot 1
  const geo = new THREE.BoxGeometry(wx, wy, wz).toNonIndexed();
  const pos = new Float32Array(geo.attributes.position.array);
  const triCount = pos.length / 9;
  const filamentIds = new Uint16Array(triCount).fill(1);

  // Color triangles facing +Z (indices 8, 9 in BoxGeometry) or +X (0,1) as slot 2
  // In Three.js BoxGeometry: +X=0..1, -X=2..3, +Y=4..5, -Y=6..7, +Z=8..9, -Z=10..11
  filamentIds[0] = 2;
  filamentIds[1] = 2;

  return { positions: pos, filamentIds };
}

describe('Z-Slab Evaluator & Pareto Optimizer', () => {
  it('detects massive swap reduction when laying a tall multi-color wall flat', () => {
    // Tall 10 x 10 x 60 mm tower where +X side face is slot 2 across the whole Z height
    const { positions, filamentIds } = makeColoredBoxData(10, 10, 60);
    const stats = precomputeTriangleStats(positions);

    const standing = evaluateZSlabOrientation(positions, filamentIds, stats, null, {
      layerHeight: 0.2,
      includeLayerMasks: true,
    });
    expect(standing.layerCount).toBe(300);
    expect(standing.swaps).toBe(300); // 1 swap per layer across 60mm!
    expect(standing.primeTowerHeightMm).toBeCloseTo(60, 1);

    // Run candidate generator + Pareto preset selection
    const candidates = generateCandidateOrientations(stats.normals, stats.areas);
    expect(candidates.length).toBeGreaterThanOrEqual(70);

    const evaluated = candidates.map((c) => ({
      rot3x3: c.rot3x3,
      source: c.source,
      ...evaluateZSlabOrientation(positions, filamentIds, stats, c.rot3x3, {
        layerHeight: 0.2,
      }),
    }));

    const presets = selectParetoPresets(evaluated);
    expect(presets).toHaveLength(3);

    const minWaste = presets.find((p) => p.id === 'min-waste');
    // Putting the +X slot-2 face directly onto the bed (-Z) keeps slot 2 ONLY on bottom layers!
    expect(minWaste.swaps).toBeLessThan(20);
    expect(minWaste.primeTowerHeightMm).toBeLessThan(2.0);
  });

  it('never caps or discards candidates for oversized models (> 2000 mm)', () => {
    const { positions, filamentIds } = makeColoredBoxData(1200, 800, 2200);
    const stats = precomputeTriangleStats(positions);
    const candidates = generateCandidateOrientations(stats.normals, stats.areas);
    expect(candidates.length).toBeGreaterThan(60);

    const evalRes = evaluateZSlabOrientation(
      positions,
      filamentIds,
      stats,
      candidates[0].rot3x3,
      { layerHeight: 0.2 }
    );
    expect(evalRes.heightMm).toBeCloseTo(2200, 1);
  });
});

describe('Unconstrained Multi-Part Auto-Arrange', () => {
  it('arranges overlapping parts on Z=0 with 10 mm clearance gap', () => {
    const objs = [1, 2, 3].map((i) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(40, 30, 20));
      mesh.position.set(0, 0, i * 5); // Initially overlapping & floating
      const g = new THREE.Group();
      g.name = `Part ${i}`;
      g.add(mesh);
      return g;
    });

    autoArrangeObjectsOnBed(objs, 10);

    const boxes = objs.map((o) => new THREE.Box3().setFromObject(o));
    for (const b of boxes) {
      expect(b.min.z).toBeCloseTo(0, 4);
    }

    // Check pairwise non-overlap with >= 9.99mm gap in X or Y
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i];
        const b = boxes[j];
        const gapX = Math.max(a.min.x - b.max.x, b.min.x - a.max.x);
        const gapY = Math.max(a.min.y - b.max.y, b.min.y - a.max.y);
        expect(Math.max(gapX, gapY)).toBeGreaterThanOrEqual(9.99);
      }
    }
  });
});
