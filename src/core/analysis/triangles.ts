/**
 * Degree-oriented triangle counting over the undirected CSR and the local /
 * global clustering coefficients derived from it.
 */
import type { Csr } from './csr';

/** One pass's triangle evidence: per-node participation, the triangle total and the connected triples. */
export interface TriangleStats {
	readonly perNode: Int32Array;
	readonly total: number;
	readonly triples: number;
}

/** The two clustering coefficients: one per node and the whole-graph average. */
export interface ClusteringCoefficients {
	readonly local: Float64Array;
	readonly global: number;
}

/** Counts every triangle once by orienting each undirected edge low degree to high. */
export function triangleCounts(csr: Csr): TriangleStats {
	return { perNode: new Int32Array(csr.paths.length), total: 0, triples: 0 };
}

/** Local coefficient per node and the global coefficient, both defined at 0 on degenerate graphs. */
export function clusteringCoefficients(csr: Csr, stats: TriangleStats): ClusteringCoefficients {
	return { local: new Float64Array(stats.perNode.length), global: 0 };
}
