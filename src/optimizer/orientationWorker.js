import { precomputeTriangleStats, evaluateZSlabOrientation } from './zSlabEvaluator.js';
import { generateCandidateOrientations } from './candidates.js';

/**
 * Checks whether candidate `a` dominates candidate `b` across the 4 objectives:
 * minimize swaps, minimize kLastSwap, minimize overhangArea, maximize bedArea.
 */
function dominates(a, b) {
  const notWorse =
    a.swaps <= b.swaps &&
    a.kLastSwap <= b.kLastSwap &&
    a.overhangArea <= b.overhangArea + 1e-3 &&
    a.bedArea >= b.bedArea - 1e-3;
  const strictlyBetter =
    a.swaps < b.swaps ||
    a.kLastSwap < b.kLastSwap ||
    a.overhangArea < b.overhangArea - 1e-3 ||
    a.bedArea > b.bedArea + 1e-3;
  return notWorse && strictlyBetter;
}

/**
 * Extracts Pareto frontier and picks the 3 named presets:
 * 1. Minimum Filament Waste
 * 2. Balanced
 * 3. Zero-Support / Best Surface
 */
export function selectParetoPresets(evaluated) {
  if (evaluated.length === 0) return [];

  const pareto = evaluated.filter(
    (cand, i) => !evaluated.some((other, j) => i !== j && dominates(other, cand))
  );
  const pool = pareto.length > 0 ? pareto : evaluated;

  // 1. Minimum Filament Waste
  const minWaste = [...pool].sort((a, b) => {
    if (a.swaps !== b.swaps) return a.swaps - b.swaps;
    if (a.kLastSwap !== b.kLastSwap) return a.kLastSwap - b.kLastSwap;
    return a.overhangArea - b.overhangArea;
  })[0];

  // 2. Zero-Support / Best Surface
  const zeroSupport = [...pool].sort((a, b) => {
    const overDiff = a.overhangArea - b.overhangArea;
    if (Math.abs(overDiff) > 0.5) return overDiff;
    const bedDiff = b.bedArea - a.bedArea;
    if (Math.abs(bedDiff) > 0.5) return bedDiff;
    return a.swaps - b.swaps;
  })[0];

  // 3. Balanced (normalized combined score across pool)
  const maxSwaps = Math.max(1, ...pool.map((c) => c.swaps));
  const maxTower = Math.max(1, ...pool.map((c) => c.kLastSwap));
  const maxOver = Math.max(1, ...pool.map((c) => c.overhangArea));
  const maxBed = Math.max(1, ...pool.map((c) => c.bedArea));

  const balanced = [...pool].sort((a, b) => {
    const scoreA =
      0.45 * (a.swaps / maxSwaps) +
      0.20 * (a.kLastSwap / maxTower) +
      0.25 * (a.overhangArea / maxOver) -
      0.10 * (a.bedArea / maxBed);
    const scoreB =
      0.45 * (b.swaps / maxSwaps) +
      0.20 * (b.kLastSwap / maxTower) +
      0.25 * (b.overhangArea / maxOver) -
      0.10 * (b.bedArea / maxBed);
    return scoreA - scoreB;
  })[0];

  return [
    { id: 'min-waste', label: 'Minimum Filament Waste', ...minWaste },
    { id: 'balanced', label: 'Balanced', ...balanced },
    { id: 'zero-support', label: 'Zero-Support / Best Surface', ...zeroSupport },
  ];
}

function optimizeSingleMeshData(positions, filamentIds, layerHeight, onProgress) {
  const stats = precomputeTriangleStats(positions);
  const candidates = generateCandidateOrientations(stats.normals, stats.areas);
  const evaluated = [];

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const metrics = evaluateZSlabOrientation(positions, filamentIds, stats, cand.rot3x3, {
      layerHeight,
      includeLayerMasks: false,
    });
    evaluated.push({
      rot3x3: cand.rot3x3,
      source: cand.source,
      ...metrics,
    });
    if (onProgress && (i % 10 === 0 || i === candidates.length - 1)) {
      onProgress((i + 1) / candidates.length);
    }
  }

  return {
    candidateCount: candidates.length,
    presets: selectParetoPresets(evaluated),
  };
}

// Web Worker message handler
if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  self.onmessage = (event) => {
    const { jobId, mode, parts, layerHeight = 0.2 } = event.data;

    try {
      if (mode === 'per-part' && parts.length > 0) {
        const perPartResults = [];
        for (let p = 0; p < parts.length; p++) {
          const part = parts[p];
          const res = optimizeSingleMeshData(
            part.positions,
            part.filamentIds,
            layerHeight,
            (frac) => {
              const overall = (p + frac) / parts.length;
              self.postMessage({ type: 'progress', jobId, progress: overall });
            }
          );
          perPartResults.push({
            objectUuid: part.objectUuid,
            name: part.name,
            presets: res.presets,
            candidateCount: res.candidateCount,
          });
        }
        self.postMessage({
          type: 'result',
          jobId,
          mode: 'per-part',
          perPartResults,
        });
      } else {
        // Assembly mode (single combined mesh data passed in parts[0])
        const assembly = parts[0];
        const res = optimizeSingleMeshData(
          assembly.positions,
          assembly.filamentIds,
          layerHeight,
          (frac) => self.postMessage({ type: 'progress', jobId, progress: frac })
        );
        self.postMessage({
          type: 'result',
          jobId,
          mode: 'assembly',
          presets: res.presets,
          candidateCount: res.candidateCount,
        });
      }
    } catch (err) {
      self.postMessage({
        type: 'error',
        jobId,
        message: err?.message || String(err),
      });
    }
  };
}
