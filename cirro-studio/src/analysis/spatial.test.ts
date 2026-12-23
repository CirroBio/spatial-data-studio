import { describe, expect, it } from 'vitest';
import { relabelBySize } from './labels';
import { mulberry32, randomInt } from './random';
import { kmeans, moransI, neighborhoodEnrichment, neighborPreference, nicheComposition, sampleKnn, spatialKnn } from './spatial';
import { adjustedRandIndex, cscFromDense, gaussianBlobs } from './testData';

function bruteKnnDistances(xy: Float32Array, n: number, k: number): number[][] {
  return Array.from({ length: n }, (_, i) => {
    const d: number[] = [];
    for (let j = 0; j < n; j++) if (j !== i) d.push((xy[2 * j] - xy[2 * i]) ** 2 + (xy[2 * j + 1] - xy[2 * i + 1]) ** 2);
    return d.sort((a, b) => a - b).slice(0, k);
  });
}

function knnDistances(xy: Float32Array, neighbors: Int32Array, n: number, k: number): number[][] {
  return Array.from({ length: n }, (_, i) =>
    Array.from(neighbors.subarray(i * k, i * k + k), (j) => (xy[2 * j] - xy[2 * i]) ** 2 + (xy[2 * j + 1] - xy[2 * i + 1]) ** 2));
}

function grid(width: number, height: number): Float32Array {
  const xy = new Float32Array(width * height * 2);
  for (let i = 0; i < width * height; i++) {
    xy[2 * i] = i % width;
    xy[2 * i + 1] = Math.floor(i / width);
  }
  return xy;
}

// Random positions (mulberry32, seed 42) and five genes, reproduced exactly in Python; the
// expected values are squidpy 1.8 `spatial_neighbors(coord_type='generic', n_neighs=6)`,
// `spatial_autocorr(mode='moran')` and `nhood_enrichment` on the same data.
function referenceLayout() {
  const n = 300;
  const random = mulberry32(42);
  const xy = new Float32Array(2 * n);
  const rows: number[][] = [];
  for (let i = 0; i < n; i++) {
    xy[2 * i] = random() * 100;
    xy[2 * i + 1] = random() * 100;
    const x = xy[2 * i];
    const y = xy[2 * i + 1];
    rows.push([
      Math.fround((Math.sin(x / 12) + 1) * (y / 100)),
      x > 70 ? Math.fround(y % 7) : 0,
      Math.fround(((i * 7919) % 13) / 3),
      (Math.floor(x / 10) + Math.floor(y / 10)) % 2 === 0 ? 1 : 0,
      i < 3 ? 1 : 0,
    ]);
  }
  const quadrant = Int32Array.from({ length: n }, (_, i) => (xy[2 * i] < 50 ? 0 : 1) + (xy[2 * i + 1] < 50 ? 0 : 2));
  return { n, xy, matrix: cscFromDense(rows), quadrant };
}

describe('spatialKnn', () => {
  it('finds the exact nearest neighbours, nearest first', () => {
    const random = mulberry32(1);
    const n = 2000;
    const xy = Float32Array.from({ length: 2 * n }, (_, i) => (i % 2 ? 300 : 1000) * random());
    const k = 8;
    const neighbors = spatialKnn(xy, n, k);
    expect(knnDistances(xy, neighbors, n, k)).toEqual(bruteKnnDistances(xy, n, k));
    for (let i = 0; i < n; i++) expect(neighbors.subarray(i * k, i * k + k)).not.toContain(i);
  });

  it('handles clustered, collinear and duplicated points', () => {
    const random = mulberry32(2);
    const layouts = [
      Float32Array.from({ length: 600 }, (_, i) => (i < 300 ? random() : 1e4 + random())),
      Float32Array.from({ length: 400 }, (_, i) => (i % 2 ? 5 : Math.floor(i / 2) * 0.25)),
      Float32Array.from({ length: 200 }, (_, i) => Math.floor(i / 20)),
    ];
    for (const xy of layouts) {
      const n = xy.length / 2;
      const neighbors = spatialKnn(xy, n, 6);
      expect(knnDistances(xy, neighbors, n, 6)).toEqual(bruteKnnDistances(xy, n, 6));
    }
  });

  it('rejects k that leaves too few cells', () => {
    expect(() => spatialKnn(new Float32Array(6), 3, 3)).toThrow(RangeError);
  });
});

describe('sampleKnn', () => {
  it('finds each cell\'s neighbours within its own sample when samples lie on top of one another', () => {
    const random = mulberry32(4);
    const n = 600;
    const k = 5;
    // Two samples on one origin, their cells interleaved.
    const xy = Float32Array.from({ length: 2 * n }, () => 100 * random());
    const samples = Int32Array.from({ length: n }, (_, i) => i % 2);
    const mixed = spatialKnn(xy, n, k);
    expect(mixed.some((j, e) => samples[j] !== samples[Math.floor(e / k)])).toBe(true);
    const within = sampleKnn(xy, n, k, samples);
    within.forEach((j, e) => expect(samples[j]).toBe(samples[Math.floor(e / k)]));
    for (const sample of [0, 1]) {
      const own = Float32Array.from({ length: n }, (_, v) => xy[2 * (2 * (v >> 1) + sample) + (v % 2)]);
      const alone = spatialKnn(own, n / 2, k);
      for (let c = 0; c < n / 2; c++) {
        expect(within.slice((2 * c + sample) * k, (2 * c + sample + 1) * k)).toEqual(alone.slice(c * k, (c + 1) * k).map((j) => 2 * j + sample));
      }
    }
  });

  it('gives no neighbours to a cell in no sample or in one too small', () => {
    const xy = Float32Array.from([0, 0, 1, 0, 3, 0, 0, 0, 1, 0, 5, 5]);
    expect(Array.from(sampleKnn(xy, 6, 2, Int32Array.from([0, 0, 0, 1, 1, -1])))).toEqual([1, 2, 0, 2, 1, 0, -1, -1, -1, -1, -1, -1]);
    expect(() => sampleKnn(xy, 6, 2, Int32Array.from([0, 0, 1, 1, 2, 2]))).toThrow('No sample has more than 2 cells');
  });
});

describe('moransI', () => {
  it('matches squidpy spatial_autocorr', () => {
    const { n, xy, matrix } = referenceLayout();
    const results = moransI(matrix, spatialKnn(xy, n, 6), 6, { minCells: 0 });
    const expected = [
      { gene: 'g0', I: 0.9552737022454948, pval: 0 },
      { gene: 'g1', I: 0.6908162040547274, pval: 0 },
      { gene: 'g2', I: 0.033125052636579964, pval: 0.12287340324578011, padj: 0.1839432590961837 },
      { gene: 'g3', I: 0.02960526315789472, pval: 0.14715460727694696, padj: 0.1839432590961837 },
      { gene: 'g4', I: -0.008978675645342006, pval: 0.42884183115672614, padj: 0.42884183115672614 },
    ];
    expect(results.map((r) => r.gene)).toEqual(expected.map((r) => r.gene));
    const se = Math.sqrt(0.0009871631627902389);
    results.forEach((row, i) => {
      expect(row.I).toBeCloseTo(expected[i].I, 7);
      expect(Math.abs(row.z / ((expected[i].I + 1 / 299) / se) - 1)).toBeLessThan(1e-6);
      // squidpy computes 1 - cdf(z), which underflows to 0 for the two strongest genes.
      if (expected[i].pval === 0) expect(row.pval).toBeLessThan(1e-12);
      else expect(row.pval).toBeCloseTo(expected[i].pval, 7);
      if (expected[i].padj !== undefined) expect(row.padj).toBeCloseTo(expected[i].padj, 7);
    });
  });

  it('is strongly positive for blocks and strongly negative for a checkerboard', () => {
    const side = 30;
    const xy = grid(side, side);
    const n = side * side;
    const neighbors = spatialKnn(xy, n, 4);
    const rows = Array.from({ length: n }, (_, i) => {
      const x = i % side;
      const y = Math.floor(i / side);
      return [x < side / 2 && y < side / 2 ? 2 : 0, (x + y) % 2];
    });
    const [blocks, checkerboard] = ['g0', 'g1'].map((gene) => moransI(cscFromDense(rows), neighbors, 4, { minCells: 1 }).find((r) => r.gene === gene)!);
    expect(blocks.I).toBeGreaterThan(0.7);
    expect(blocks.padj).toBeLessThan(1e-6);
    expect(checkerboard.I).toBeLessThan(-0.7);
    expect(checkerboard.z).toBeLessThan(-10);
  });

  it('skips genes detected in too few cells', () => {
    const { n, xy, matrix } = referenceLayout();
    const genes = moransI(matrix, spatialKnn(xy, n, 6), 6, { minCells: 10 }).map((r) => r.gene);
    expect(genes).not.toContain('g4');
    expect(genes).toHaveLength(4);
  });

  it('counts the cells that express a gene among those with neighbours alone', () => {
    const random = mulberry32(13);
    const xy = Float32Array.from({ length: 80 }, () => random());
    // g0 is in 2 cells of the sample used and in every cell of none.
    const samples = Int32Array.from({ length: 40 }, (_, i) => (i < 20 ? 0 : -1));
    const matrix = cscFromDense(Array.from({ length: 40 }, (_, i) => [i < 2 || i >= 20 ? 1 : 0, 1 + random()]));
    expect(moransI(matrix, sampleKnn(xy, 40, 4, samples), 4, { minCells: 10, samples }).map((r) => r.gene)).toEqual(['g1']);
  });

  it('does not test a gene constant within each sample, whatever rounding leaves of it', () => {
    const random = mulberry32(14);
    const xy = Float32Array.from({ length: 180 }, () => random());
    const samples = Int32Array.from({ length: 90 }, (_, i) => i % 3);
    const matrix = cscFromDense(Array.from({ length: 90 }, (_, i) => [[0.1, 0.7, 1.3][i % 3], 1 + random()]));
    expect(moransI(matrix, sampleKnn(xy, 90, 5, samples), 5, { minCells: 1, samples }).map((r) => r.gene)).toEqual(['g1']);
  });

  it('refuses samples whose cells are all neighbours of one another', () => {
    const xy = Float32Array.from({ length: 20 }, (_, i) => i * i);
    const samples = Int32Array.from({ length: 10 }, (_, i) => i % 2);
    const matrix = cscFromDense(Array.from({ length: 10 }, (_, i) => [i + 1]));
    expect(() => moransI(matrix, sampleKnn(xy, 10, 4, samples), 4, { minCells: 1, samples })).toThrow('no gene can have a pattern');
  });

  it('compares cells with their own sample, so a gene higher in one sample has no pattern', () => {
    const side = 30;
    const n = 2 * side * side;
    const random = mulberry32(6);
    const samples = Int32Array.from({ length: n }, (_, i) => (i < n / 2 ? 0 : 1));
    // The samples side by side: their cells mix only along the shared edge.
    const xy = grid(side, 2 * side);
    // g0 differs between the samples and is noise within them; g1 is high on one side of each.
    const matrix = cscFromDense(Array.from({ length: n }, (_, i) => [5 * samples[i] + random() + 1, (i % side < side / 2 ? 2 : 1) + random()]));
    const together = moransI(matrix, spatialKnn(xy, n, 6), 6, { minCells: 1 }).find((r) => r.gene === 'g0')!;
    expect(together.I).toBeGreaterThan(0.8);
    const [first, second] = moransI(matrix, sampleKnn(xy, n, 6, samples), 6, { minCells: 1, samples });
    expect(first.gene).toBe('g1');
    expect(first.z).toBeGreaterThan(20);
    expect(Math.abs(second.z)).toBeLessThan(3);
  });

  it('has z-scores of mean 0 and variance 1 over noise in several samples', () => {
    const n = 60;
    const random = mulberry32(8);
    const xy = Float32Array.from({ length: 2 * n }, () => random());
    // Small samples of unlike sizes, where the moments differ most from one sample's, one
    // too small to use and a cell in none.
    const samples = Int32Array.from({ length: n }, (_, i) => (i < 12 ? 0 : i < 32 ? 1 : i < 56 ? 2 : i < 59 ? 3 : -1));
    const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
    const nGenes = 20_000;
    const matrix = cscFromDense(Array.from({ length: n }, () => Array.from({ length: nGenes }, normal)));
    const z = moransI(matrix, sampleKnn(xy, n, 4, samples), 4, { minCells: 0, samples }).map((r) => r.z);
    const mean = z.reduce((sum, v) => sum + v, 0) / nGenes;
    const variance = z.reduce((sum, v) => sum + (v - mean) ** 2, 0) / nGenes;
    // Four standard errors of each over this many genes.
    expect(Math.abs(mean)).toBeLessThan(4 / Math.sqrt(nGenes));
    expect(Math.abs(variance - 1)).toBeLessThan(4 * Math.sqrt(2 / nGenes));
  });
});

/** Every order of `items`. */
function orders(items: number[]): number[][] {
  if (items.length < 2) return [items];
  return items.flatMap((item, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

/** z-scores against every shuffle of the labels within each sample, one by one. */
function everyShuffle(codes: Int32Array, nCategories: number, neighbors: Int32Array, k: number, samples: Int32Array): number[] {
  const count = (labels: ArrayLike<number>) => {
    const counts = new Array<number>(nCategories * nCategories).fill(0);
    neighbors.forEach((j, e) => {
      const a = labels[Math.floor(e / k)];
      if (j >= 0 && a >= 0 && labels[j] >= 0) counts[a * nCategories + labels[j]]++;
    });
    return counts;
  };
  let shuffled = [Array.from(codes)];
  for (const sample of new Set(samples)) {
    const cells = [...codes.keys()].filter((i) => samples[i] === sample && codes[i] >= 0);
    const labels = orders(cells.map((i) => codes[i]));
    shuffled = shuffled.flatMap((base) => labels.map((order) => {
      const out = [...base];
      cells.forEach((cell, c) => { out[cell] = order[c]; });
      return out;
    }));
  }
  const all = shuffled.map(count);
  return count(codes).map((observed, c) => {
    const mean = all.reduce((sum, counts) => sum + counts[c], 0) / all.length;
    const variance = all.reduce((sum, counts) => sum + (counts[c] - mean) ** 2, 0) / all.length;
    return variance > 1e-9 ? (observed - mean) / Math.sqrt(variance) : NaN;
  });
}

/** Equal to 9 places, and NaN only together. */
function expectClose(found: Float64Array, expected: number[]) {
  expect(Array.from(found, Number.isNaN)).toEqual(expected.map(Number.isNaN));
  expected.forEach((v, i) => { if (!Number.isNaN(v)) expect(found[i]).toBeCloseTo(v, 9); });
}

describe('neighborhoodEnrichment', () => {
  it('counts neighbour pairs exactly as squidpy and gives comparable z-scores', () => {
    const { n, xy, quadrant } = referenceLayout();
    const { counts, z } = neighborhoodEnrichment(quadrant, 4, spatialKnn(xy, n, 6), 6);
    expect(Array.from(counts)).toEqual([364, 23, 21, 0, 19, 398, 1, 14, 17, 0, 427, 30, 0, 19, 27, 440]);
    // squidpy's z over 1,000 permutations, which differ from the exact ones by their noise.
    const squidpyZ = [26.3, -8.71, -9.74, -12.58, -9.17, 26.63, -12.25, -11.16, -9.87, -12.6, 26.1, -10.31, -12.09, -10.25, -11.0, 25.98];
    squidpyZ.forEach((expected, c) => expect(Math.abs(z[c] / expected - 1)).toBeLessThan(0.15));
  });

  it('finds two separated halves enriched with themselves and leaves unlabelled cells out', () => {
    const side = 40;
    const n = side * side;
    const xy = grid(side, side);
    const codes = Int32Array.from({ length: n }, (_, i) => (i % 17 === 0 ? -1 : i % side < side / 2 ? 0 : 1));
    const neighbors = spatialKnn(xy, n, 6);
    const { counts, z } = neighborhoodEnrichment(codes, 2, neighbors, 6);
    expect(z[0]).toBeGreaterThan(5);
    expect(z[3]).toBeGreaterThan(5);
    expect(z[1]).toBeLessThan(-5);
    let labelledEdges = 0;
    for (let i = 0; i < n; i++) for (let e = 0; e < 6; e++) if (codes[i] >= 0 && codes[neighbors[i * 6 + e]] >= 0) labelledEdges++;
    expect(counts.reduce((a, b) => a + b, 0)).toBe(labelledEdges);
  });

  it('gives the z-scores of every possible shuffle', () => {
    const random = mulberry32(5);
    const xy = Float32Array.from({ length: 16 }, () => random());
    const codes = Int32Array.from([0, 1, 0, -1, 2, 1, 0, 1]);
    const neighbors = spatialKnn(xy, 8, 3);
    const { z } = neighborhoodEnrichment(codes, 3, neighbors, 3);
    expectClose(z, everyShuffle(codes, 3, neighbors, 3, new Int32Array(8)));
  });

  it('shuffles labels within each sample only', () => {
    const random = mulberry32(11);
    const xy = Float32Array.from({ length: 24 }, () => random());
    // Two samples on one origin, one too small to use, and a cell in none.
    const samples = Int32Array.from([0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 2, -1]);
    const codes = Int32Array.from([0, 1, 0, 1, 1, 0, 0, 1, 2, 1, 0, 1]);
    const neighbors = sampleKnn(xy, 12, 2, samples);
    const { counts, z } = neighborhoodEnrichment(codes, 3, neighbors, 2, samples);
    expect(counts.reduce((sum, v) => sum + v, 0)).toBe(20);
    expectClose(z, everyShuffle(codes, 3, neighbors, 2, samples));
  });

  it('has no z-score where every shuffle gives the same count', () => {
    const { n, xy } = referenceLayout();
    const { counts, z } = neighborhoodEnrichment(new Int32Array(n), 2, spatialKnn(xy, n, 6), 6);
    expect(Array.from(counts)).toEqual([6 * n, 0, 0, 0]);
    expect(Array.from(z)).toEqual([NaN, NaN, NaN, NaN]);
    // Every cell the neighbour of every other: the counts follow from the group sizes.
    for (let cells = 3; cells <= 60; cells++) {
      const codes = Int32Array.from({ length: cells }, (_, i) => (i * i) % 3);
      const all = neighborhoodEnrichment(codes, 3, spatialKnn(xy.slice(0, 2 * cells), cells, cells - 1), cells - 1).z;
      expect(Array.from(all).every(Number.isNaN)).toBe(true);
    }
  });

  it('has a z-score for a large group with few cells outside it', () => {
    const n = 1_000_000;
    const side = 1000;
    const codes = Int32Array.from({ length: n }, (_, i) => Number(i % (n / 8) === 5));
    const { z } = neighborhoodEnrichment(codes, 2, spatialKnn(grid(side, side), n, 6), 6);
    expect(Array.from(z).every(Number.isFinite)).toBe(true);
  });
});

/** `kmeans` with every distance measured in every iteration. */
function plainKmeans(data: Float32Array, n: number, dim: number, nClusters: number, seed: number): { labels: Int32Array; emptied: number } {
  const random = mulberry32(seed);
  const point = (i: number) => Array.from(data.subarray(i * dim, (i + 1) * dim));
  const distance = (i: number, centre: number[]) => centre.reduce((d, v, t) => d + (data[i * dim + t] - v) ** 2, 0);
  const cells = Array.from({ length: n }, (_, i) => i);
  const centres = [point(randomInt(random, n))];
  while (centres.length < nClusters) {
    const nearest = cells.map((i) => Math.min(...centres.map((c) => distance(i, c))));
    const total = nearest.reduce((a, b) => a + b, 0);
    let pick = randomInt(random, n);
    if (total > 0) {
      let target = random() * total;
      const at = nearest.findIndex((d) => (target -= d) <= 0 && d > 0);
      if (at >= 0) pick = at;
    }
    centres.push(point(pick));
  }
  let labels = new Int32Array(n).fill(-1);
  let emptied = 0;
  for (;;) {
    const distances = cells.map((i) => centres.map((c) => distance(i, c)));
    const next = Int32Array.from(distances, (d) => d.indexOf(Math.min(...d)));
    if (next.every((c, i) => c === labels[i])) return { labels: relabelBySize(labels), emptied };
    labels = next;
    const nearest = distances.map((d) => Math.min(...d));
    for (let c = 0; c < nClusters; c++) {
      const members = cells.filter((i) => labels[i] === c);
      if (members.length) {
        centres[c] = centres[c].map((_, t) => members.reduce((sum, i) => sum + data[i * dim + t], 0) / members.length);
        continue;
      }
      emptied++;
      const far = nearest.indexOf(Math.max(...nearest));
      centres[c] = point(far);
      nearest[far] = 0;
    }
  }
}

describe('niches', () => {
  it('describes each neighbourhood by its category fractions, counting the cell itself', () => {
    const codes = Int32Array.from([0, 1, 1, -1]);
    const neighbors = Int32Array.from([1, 2, 0, 3, 3, 0, 1, 2]);
    expect(Array.from(nicheComposition(codes, 2, neighbors, 2))).toEqual([1 / 3, 2 / 3, 1 / 2, 1 / 2, 1 / 2, 1 / 2, 0, 1].map(Math.fround));
  });

  it('k-means gives the labels of measuring every distance every time', () => {
    const random = mulberry32(10);
    const scattered = Float32Array.from({ length: 900 * 3 }, () => random() * 1000);
    // As neighbourhood fractions are: many of them equal.
    const fractions = Float32Array.from({ length: 900 * 3 }, () => Math.floor(random() * 4) / 11);
    for (const data of [scattered, fractions]) {
      for (const k of [1, 2, 9, 60]) {
        for (let seed = 0; seed < 4; seed++) expect(kmeans(data, 900, 3, k, seed), `k ${k}, seed ${seed}`).toEqual(plainKmeans(data, 900, 3, k, seed).labels);
      }
    }
  });

  it.each([
    // Found by search: random points seldom leave a centre with none.
    ['a centre that loses its last point', 8, 1902, (random: () => number) => random() * 1000],
    ['more centres than different points', 8, 0, (random: () => number) => Math.floor(random() * 2)],
  ])('k-means restarts %s where measuring every distance would', (_, k, seed, coordinate) => {
    const random = mulberry32(10);
    const data = Float32Array.from({ length: 60 }, () => coordinate(random));
    const plain = plainKmeans(data, 30, 2, k, seed);
    expect(plain.emptied).toBeGreaterThan(0);
    expect(kmeans(data, 30, 2, k, seed)).toEqual(plain.labels);
  });

  it('k-means recovers separated blobs, largest cluster first', () => {
    const { points, labels, n } = gaussianBlobs(3, 200, 4, 12, 9);
    const found = kmeans(points.subarray(0, (n - 50) * 4), n - 50, 4, 3, 1);
    expect(adjustedRandIndex(found, labels.subarray(0, n - 50))).toBe(1);
    const sizes = [0, 1, 2].map((c) => found.filter((l) => l === c).length);
    expect(sizes[0]).toBeGreaterThanOrEqual(sizes[1]);
    expect(sizes[1]).toBeGreaterThanOrEqual(sizes[2]);
  });
});

describe('neighborPreference', () => {
  it('finds the direction of a preference', () => {
    // Each of a few cells of 0 sits among cells of 1; most cells of 1 are far from any 0.
    const side = 30;
    const codes = Int32Array.from({ length: side * side }, (_, i) => (i % side < 10 ? Number(!(i % 5 === 2 && Math.floor(i / side) % 5 === 2)) : 1 + (i % 2)));
    const neighbors = spatialKnn(grid(side, side), codes.length, 6);
    const { touching, each, z } = neighborPreference(codes, 3, neighbors, 6, undefined, { nShuffles: 200 });
    expect(touching[0 * 3 + 1]).toBe(1);
    expect(touching[1 * 3 + 0]).toBeLessThan(0.4);
    // Six neighbours, all of 1; a cell of 1 has at most one of the scattered 0s.
    expect(each[0 * 3 + 1]).toBe(6);
    expect(each[1 * 3 + 0]).toBe(1);
    expect(z[0 * 3 + 1]).toBeGreaterThan(z[1 * 3 + 0] + 2);
  });

  it('nears the mean and spread of every shuffle within each sample', () => {
    const random = mulberry32(8);
    const xy = Float32Array.from({ length: 20 }, () => random());
    const samples = Int32Array.from([0, 0, 0, 0, 0, 1, 1, 1, 1, -1]);
    const codes = Int32Array.from([0, 0, 1, 1, 1, 0, 1, 1, -1, 0]);
    const neighbors = sampleKnn(xy, 10, 2, samples);
    // Every arrangement of the labels: 2 zeros in 5 places, 1 zero in 3.
    const ratios: number[][] = [];
    const conditional = (labels: number[]) => [0, 1, 2, 3].map((c) => {
      const [a, b] = [c >> 1, c & 1];
      const having = labels.map((l, i) => (l === a && neighbors[2 * i] >= 0 ? [0, 1].filter((e) => labels[neighbors[2 * i + e]] === b).length : 0)).filter((v) => v > 0);
      return having.length ? having.reduce((x, y) => x + y, 0) / having.length : 0;
    });
    for (let p = 0; p < 5; p++) for (let q = p + 1; q < 5; q++) for (let r = 5; r < 8; r++) {
      ratios.push(conditional(Array.from(codes, (code, i) => (code < 0 || i === 9 ? code : Number(i !== p && i !== q && i !== r)))));
    }
    const observed = conditional(Array.from(codes));
    const { z } = neighborPreference(codes, 2, neighbors, 2, samples, { nShuffles: 60_000 });
    observed.forEach((v, c) => {
      const all = ratios.map((r) => r[c]);
      const mean = all.reduce((x, y) => x + y, 0) / all.length;
      const sd = Math.sqrt(all.reduce((x, y) => x + (y - mean) ** 2, 0) / all.length);
      if (sd < 1e-12) expect(z[c]).toBeNaN();
      else expect(z[c]).toBeCloseTo((v - mean) / sd, 1);
    });
  });
});
