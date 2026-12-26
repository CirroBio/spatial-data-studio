// Leiden community detection (Traag, Waltman & van Eck 2019, "From Louvain to Leiden:
// guaranteeing well-connected communities"), maximising modularity with a resolution
// parameter (the RB configuration model). Ported from the authors' reference
// implementation (CWTS networkanalysis: FastLocalMovingAlgorithm, LocalMergingAlgorithm,
// LeidenAlgorithm), where modularity is CPM with node weight = strength and resolution
// γ / 2m. Several graphs over the same nodes are clustered at once by the sum of their
// modularities (a multiplex partition, as leidenalg's and SpatialLeiden's).
// The license of networkanalysis is in public/THIRD_PARTY_LICENSES.txt.
import { relabelBySize } from './labels';
import { silent, type Progress } from './progress';
import { mulberry32, shuffle, type Random } from './random';

/** A symmetric weighted graph as CSR: node i's neighbours are
 * indices[indptr[i]..indptr[i+1]] with the matching weights. No self-loops. */
export interface WeightedGraph {
  indptr: Int32Array;
  indices: Int32Array;
  weights: Float64Array;
}

/** A second graph over the same nodes, and how much it counts beside the first: at 1, its
 * edges weigh as much in total as the first one's. */
export interface GraphLayer {
  graph: WeightedGraph;
  weight: number;
}

export interface LeidenOptions {
  resolution?: number;
  seed?: number;
  // θ in the refinement step's random merge; 0.01 as in leidenalg and igraph.
  randomness?: number;
  layer?: GraphLayer;
}

interface Network {
  nNodes: number;
  indptr: Int32Array;
  neighbors: Int32Array;
  weights: Float64Array;
  // Each node's strength in each graph, nNodes × gamma.length.
  nodeWeight: Float64Array;
}

interface Clustering {
  clusters: Int32Array;
  nClusters: number;
}

// Iterations repeat until nothing moves; the cap only guards against floating-point ties
// letting two moves undo each other forever.
const MAX_ITERATIONS = 50;

/** Community labels for every node, renumbered so community 0 is the largest. */
export function leiden(graph: WeightedGraph, options: LeidenOptions = {}, progress: Progress = silent): Int32Array {
  const { resolution = 1, seed = 0, randomness = 0.01, layer } = options;
  const n = graph.indptr.length - 1;
  const clustering: Clustering = { clusters: Int32Array.from({ length: n }, (_, v) => v), nClusters: n };
  const graphs = layer && layer.weight > 0 && total(layer.graph) > 0 && total(graph) > 0
    ? [graph, scaled(layer.graph, (layer.weight * total(graph)) / total(layer.graph))] : [graph];
  if (total(graph) === 0) return relabelBySize(clustering.clusters);
  const nodeWeight = new Float64Array(n * graphs.length);
  graphs.forEach((g, l) => {
    for (let v = 0; v < n; v++) {
      for (let e = g.indptr[v]; e < g.indptr[v + 1]; e++) nodeWeight[v * graphs.length + l] += g.weights[e];
    }
  });
  const edges = graphs.length === 1 ? graph : joined(graphs[0], graphs[1]);
  const network: Network = { nNodes: n, indptr: edges.indptr, neighbors: edges.indices, weights: edges.weights, nodeWeight };
  const gamma = graphs.map((g) => resolution / total(g));
  const random = mulberry32(seed);
  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
    const moved = improve(network, clustering, gamma, randomness, random);
    progress(1 - 0.5 ** (iteration + 1), `Leiden iteration ${iteration + 1}: ${clustering.nClusters} communities`);
    if (!moved) break;
  }
  progress(1, `Leiden: ${clustering.nClusters} communities`);
  return relabelBySize(clustering.clusters);
}

const total = (graph: WeightedGraph) => graph.weights.reduce((sum, w) => sum + w, 0);

const scaled = (graph: WeightedGraph, factor: number): WeightedGraph => ({ ...graph, weights: graph.weights.map((w) => w * factor) });

/** The edges of both graphs, node by node. Two nodes joined in both keep two edges. */
function joined(a: WeightedGraph, b: WeightedGraph): WeightedGraph {
  const indptr = a.indptr.map((p, v) => p + b.indptr[v]);
  const indices = new Int32Array(a.indices.length + b.indices.length);
  const weights = new Float64Array(indices.length);
  for (let v = 0; v + 1 < indptr.length; v++) {
    let at = indptr[v];
    for (const g of [a, b]) {
      indices.set(g.indices.subarray(g.indptr[v], g.indptr[v + 1]), at);
      weights.set(g.weights.subarray(g.indptr[v], g.indptr[v + 1]), at);
      at += g.indptr[v + 1] - g.indptr[v];
    }
  }
  return { indptr, indices, weights };
}

/** One Leiden iteration on `network`, starting from and updating `clustering`. */
function improve(network: Network, clustering: Clustering, gamma: number[], randomness: number, random: Random): boolean {
  let moved = moveNodesFast(network, clustering, gamma, random);
  if (clustering.nClusters === network.nNodes) return moved;
  let refinement = refine(network, clustering, gamma, randomness, random);
  // When refinement merges nothing, aggregating by it would not shrink the network;
  // aggregate by the clustering itself instead, as igraph does.
  if (refinement.nClusters === network.nNodes) refinement = { clusters: Int32Array.from(clustering.clusters), nClusters: clustering.nClusters };
  const reduced = aggregate(network, refinement);
  const reducedClustering: Clustering = { clusters: new Int32Array(refinement.nClusters), nClusters: clustering.nClusters };
  for (let v = 0; v < network.nNodes; v++) reducedClustering.clusters[refinement.clusters[v]] = clustering.clusters[v];
  moved = improve(reduced, reducedClustering, gamma, randomness, random) || moved;
  for (let v = 0; v < network.nNodes; v++) clustering.clusters[v] = reducedClustering.clusters[refinement.clusters[v]];
  clustering.nClusters = reducedClustering.nClusters;
  return moved;
}

function randomOrder(n: number, random: Random): Int32Array {
  const order = Int32Array.from({ length: n }, (_, i) => i);
  shuffle(order, random);
  return order;
}

function maxDegree(network: Network): number {
  let max = 0;
  for (let v = 0; v < network.nNodes; v++) max = Math.max(max, network.indptr[v + 1] - network.indptr[v]);
  return max;
}

/** Renumbers clusters 0..k-1 in order of their old ids and returns k. */
function removeEmptyClusters(clusters: Int32Array): number {
  let max = -1;
  for (const c of clusters) if (c > max) max = c;
  const rename = new Int32Array(max + 1).fill(-1);
  for (const c of clusters) rename[c] = 0;
  let next = 0;
  for (let c = 0; c <= max; c++) if (rename[c] === 0) rename[c] = next++;
  for (let v = 0; v < clusters.length; v++) clusters[v] = rename[clusters[v]];
  return next;
}

/** Local moving with a queue: each node goes to the neighbouring (or an empty) cluster
 * with the largest quality gain; neighbours of a moved node are revisited. */
function moveNodesFast(network: Network, clustering: Clustering, gamma: number[], random: Random): boolean {
  const { nNodes: n, indptr, neighbors, weights, nodeWeight } = network;
  const { clusters } = clustering;
  const L = gamma.length;
  const clusterWeight = new Float64Array(n * L);
  const clusterSize = new Int32Array(n);
  // The weight expected by chance between node v and cluster c.
  const expected = (v: number, c: number) => {
    let sum = nodeWeight[v * L] * clusterWeight[c * L] * gamma[0];
    for (let l = 1; l < L; l++) sum += nodeWeight[v * L + l] * clusterWeight[c * L + l] * gamma[l];
    return sum;
  };
  for (let v = 0; v < n; v++) {
    for (let l = 0; l < L; l++) clusterWeight[clusters[v] * L + l] += nodeWeight[v * L + l];
    clusterSize[clusters[v]]++;
  }
  const unused = new Int32Array(n);
  let nUnused = 0;
  for (let c = n - 1; c >= 0; c--) if (clusterSize[c] === 0) unused[nUnused++] = c;

  const order = randomOrder(n, random);
  const edgeWeightTo = new Float64Array(n);
  const candidates = new Int32Array(maxDegree(network) + 1);
  const stable = new Uint8Array(n);
  let nUnstable = n;
  let i = 0;
  let moved = false;
  do {
    const v = order[i];
    const current = clusters[v];
    for (let l = 0; l < L; l++) clusterWeight[current * L + l] -= nodeWeight[v * L + l];
    clusterSize[current]--;
    if (clusterSize[current] === 0) unused[nUnused++] = current;

    // Candidates: an empty cluster plus every cluster v has an edge into.
    candidates[0] = unused[nUnused - 1];
    let nCandidates = 1;
    for (let e = indptr[v]; e < indptr[v + 1]; e++) {
      const c = clusters[neighbors[e]];
      if (edgeWeightTo[c] === 0) candidates[nCandidates++] = c;
      edgeWeightTo[c] += weights[e];
    }
    // Ties keep the node where it was, which guarantees convergence.
    let best = current;
    let bestGain = edgeWeightTo[current] - expected(v, current);
    for (let t = 0; t < nCandidates; t++) {
      const c = candidates[t];
      const gain = edgeWeightTo[c] - expected(v, c);
      if (gain > bestGain) {
        best = c;
        bestGain = gain;
      }
      edgeWeightTo[c] = 0;
    }

    for (let l = 0; l < L; l++) clusterWeight[best * L + l] += nodeWeight[v * L + l];
    clusterSize[best]++;
    if (best === unused[nUnused - 1]) nUnused--;
    stable[v] = 1;
    nUnstable--;
    if (best !== current) {
      clusters[v] = best;
      for (let e = indptr[v]; e < indptr[v + 1]; e++) {
        const u = neighbors[e];
        if (stable[u] && clusters[u] !== best) {
          stable[u] = 0;
          nUnstable++;
          order[(i + nUnstable) % n] = u;
        }
      }
      moved = true;
    }
    i = i + 1 < n ? i + 1 : 0;
  } while (nUnstable > 0);
  clustering.nClusters = removeEmptyClusters(clusters);
  return moved;
}

/** The refinement step: within each cluster, singletons merge into well-connected
 * sub-clusters, choosing among positive-gain options at random with probability
 * ∝ exp(gain / θ). Sub-clusters never cross cluster boundaries. */
function refine(network: Network, clustering: Clustering, gamma: number[], randomness: number, random: Random): Clustering {
  const { nNodes: n, indptr, neighbors, weights, nodeWeight } = network;
  const { clusters } = clustering;
  const refined = Int32Array.from({ length: n }, (_, v) => v);
  const L = gamma.length;
  const coarseWeight = new Float64Array(clustering.nClusters * L);
  for (let v = 0; v < n; v++) for (let l = 0; l < L; l++) coarseWeight[clusters[v] * L + l] += nodeWeight[v * L + l];
  const refinedWeight = Float64Array.from(nodeWeight);
  // The weights expected by chance: between sub-cluster c and the rest of its cluster, and
  // between node v and sub-cluster c.
  const expectedRest = (c: number, coarse: number) => {
    let sum = 0;
    for (let l = 0; l < L; l++) sum += refinedWeight[c * L + l] * (coarseWeight[coarse * L + l] - refinedWeight[c * L + l]) * gamma[l];
    return sum;
  };
  const expected = (v: number, c: number) => {
    let sum = 0;
    for (let l = 0; l < L; l++) sum += nodeWeight[v * L + l] * refinedWeight[c * L + l] * gamma[l];
    return sum;
  };
  // Weight of edges from each sub-cluster to the rest of its cluster.
  const external = new Float64Array(n);
  for (let v = 0; v < n; v++) {
    for (let e = indptr[v]; e < indptr[v + 1]; e++) if (clusters[neighbors[e]] === clusters[v]) external[v] += weights[e];
  }
  const nonSingleton = new Uint8Array(n);
  const edgeWeightTo = new Float64Array(n);
  const candidates = new Int32Array(maxDegree(network) + 1);
  const cumulative = new Float64Array(candidates.length);
  const order = randomOrder(n, random);
  for (const v of order) {
    const coarse = clusters[v];
    if (nonSingleton[v] || external[v] < expectedRest(v, coarse)) continue;
    refinedWeight.fill(0, v * L, (v + 1) * L);
    external[v] = 0;

    candidates[0] = v;
    let nCandidates = 1;
    for (let e = indptr[v]; e < indptr[v + 1]; e++) {
      const u = neighbors[e];
      if (clusters[u] !== coarse) continue;
      const c = refined[u];
      if (edgeWeightTo[c] === 0) candidates[nCandidates++] = c;
      edgeWeightTo[c] += weights[e];
    }
    let best = v;
    let bestGain = 0;
    let totalTransformed = 0;
    for (let t = 0; t < nCandidates; t++) {
      const c = candidates[t];
      if (external[c] >= expectedRest(c, coarse)) {
        const gain = edgeWeightTo[c] - expected(v, c);
        if (gain > bestGain) {
          best = c;
          bestGain = gain;
        }
        if (gain >= 0) totalTransformed += Math.exp(gain / randomness);
      }
      cumulative[t] = totalTransformed;
      edgeWeightTo[c] = 0;
    }
    let chosen = best;
    // exp overflows for large gains; the reference implementation then takes the best.
    if (totalTransformed < Infinity) {
      const r = totalTransformed * random();
      let lo = 0;
      let hi = nCandidates - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cumulative[mid] >= r) hi = mid;
        else lo = mid + 1;
      }
      chosen = candidates[lo];
    }

    for (let l = 0; l < L; l++) refinedWeight[chosen * L + l] += nodeWeight[v * L + l];
    for (let e = indptr[v]; e < indptr[v + 1]; e++) {
      const u = neighbors[e];
      if (clusters[u] !== coarse) continue;
      external[chosen] += refined[u] === chosen ? -weights[e] : weights[e];
    }
    if (chosen !== v) {
      refined[v] = chosen;
      nonSingleton[chosen] = 1;
    }
  }
  return { clusters: refined, nClusters: removeEmptyClusters(refined) };
}

/** The network whose nodes are the clusters of `clustering`, with summed node weights
 * and summed edge weights between clusters; edges inside a cluster are dropped. */
function aggregate(network: Network, clustering: Clustering): Network {
  const { nNodes: n, indptr, neighbors, weights, nodeWeight } = network;
  const { clusters, nClusters } = clustering;
  const L = nodeWeight.length / n;
  const start = new Int32Array(nClusters + 1);
  for (let v = 0; v < n; v++) start[clusters[v] + 1]++;
  for (let c = 0; c < nClusters; c++) start[c + 1] += start[c];
  const members = new Int32Array(n);
  const fill = start.slice(0, nClusters);
  for (let v = 0; v < n; v++) members[fill[clusters[v]]++] = v;

  const reducedWeight = new Float64Array(nClusters * L);
  const reducedIndptr = new Int32Array(nClusters + 1);
  const reducedNeighbors = new Int32Array(neighbors.length);
  const reducedWeights = new Float64Array(neighbors.length);
  const seenBy = new Int32Array(nClusters).fill(-1);
  const slot = new Int32Array(nClusters);
  let edges = 0;
  for (let c = 0; c < nClusters; c++) {
    for (let m = start[c]; m < start[c + 1]; m++) {
      const v = members[m];
      for (let l = 0; l < L; l++) reducedWeight[c * L + l] += nodeWeight[v * L + l];
      for (let e = indptr[v]; e < indptr[v + 1]; e++) {
        const d = clusters[neighbors[e]];
        if (d === c) continue;
        if (seenBy[d] !== c) {
          seenBy[d] = c;
          slot[d] = edges;
          reducedNeighbors[edges] = d;
          reducedWeights[edges] = 0;
          edges++;
        }
        reducedWeights[slot[d]] += weights[e];
      }
    }
    reducedIndptr[c + 1] = edges;
  }
  return {
    nNodes: nClusters,
    indptr: reducedIndptr,
    neighbors: reducedNeighbors.slice(0, edges),
    weights: reducedWeights.slice(0, edges),
    nodeWeight: reducedWeight,
  };
}
