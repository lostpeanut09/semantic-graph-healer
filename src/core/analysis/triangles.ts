/**
 * Degree-oriented triangle counting over the undirected CSR and the local /
 * global clustering coefficients derived from it (ANL-14).
 *
 * Orienting every undirected edge from lower (degree, path) to higher bounds
 * the enumeration to the forward adjacency - the sparse form of O(m^1.5)
 * instead of a cubic triple loop (T-06-11) - and each triangle is visited
 * exactly once, at its lowest node in that total order. Every coefficient is
 * defined at 0 on a degenerate graph, so no division can produce NaN (T-06-12).
 */
import { compareCodeUnits } from '../detection/id';
import type { Csr } from './csr';

/** One pass's triangle evidence: per-node participation, the triangle total and the connected triples. */
export interface TriangleStats {
	/** Triangles each node belongs to. */
	readonly perNode: Int32Array;
	/** Total triangles, counted once each. */
	readonly total: number;
	/** Connected triples: `sum C(degree, 2)`, the denominator of the global coefficient. */
	readonly triples: number;
}

/** The two clustering coefficients: one per node and the whole-graph average. */
export interface ClusteringCoefficients {
	readonly local: Float64Array;
	/** The whole-graph coefficient; named for the summary key it feeds (`clusteringGlobal`). */
	readonly globalCoefficient: number;
}

/**
 * Counts every triangle once by orienting each undirected edge low degree to
 * high, ties broken by path in code units, then testing only forward edges for
 * closure. Iterative throughout: no recursion over the adjacency.
 */
export function triangleCounts(csr: Csr): TriangleStats {
	const n = csr.paths.length;
	const forward: number[][] = Array.from({ length: n }, () => []);
	for (let u = 0; u < n; u++) {
		const list = forward[u]!;
		for (let edge = csr.offsets[u]!; edge < csr.offsets[u + 1]!; edge++) {
			const v = csr.targets[edge]!;
			if (v === u) continue; // a self loop never closes a triangle
			const byDegree = csr.outDegree[u]! - csr.outDegree[v]!;
			if (
				byDegree < 0 ||
				(byDegree === 0 && compareCodeUnits(csr.paths[u]!, csr.paths[v]!) < 0)
			) {
				list.push(v);
			}
		}
	}
	const forwardSet = forward.map((list) => new Set(list));

	const perNode = new Int32Array(n);
	let total = 0;
	for (let u = 0; u < n; u++) {
		const closure = forwardSet[u]!;
		for (const v of forward[u]!) {
			for (const w of forward[v]!) {
				if (!closure.has(w)) continue;
				perNode[u] = perNode[u]! + 1;
				perNode[v] = perNode[v]! + 1;
				perNode[w] = perNode[w]! + 1;
				total += 1;
			}
		}
	}

	let triples = 0;
	for (let v = 0; v < n; v++) {
		const degree = csr.outDegree[v]!;
		triples += (degree * (degree - 1)) / 2;
	}
	return { perNode, total, triples };
}

/**
 * Local coefficient `2T(v) / (d(v)(d-1))` (0 below two neighbours) and global
 * `3T / triples` (0 when there is no triple). Degrees come from the CSR, not
 * from the stats, so the pair is always consistent with the same graph.
 */
export function clusteringCoefficients(csr: Csr, stats: TriangleStats): ClusteringCoefficients {
	const n = csr.paths.length;
	const local = new Float64Array(n);
	for (let v = 0; v < n; v++) {
		const degree = csr.outDegree[v]!;
		local[v] = degree > 1 ? (2 * (stats.perNode[v] ?? 0)) / (degree * (degree - 1)) : 0;
	}
	const globalCoefficient = stats.triples === 0 ? 0 : (3 * stats.total) / stats.triples;
	return { local, globalCoefficient };
}
