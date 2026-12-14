/**
 * Brandes betweenness and harmonic closeness over the undirected CSR: the
 * exact kernels' contracts (star normalization, path closed form, one BFS per
 * pivot, disconnected closeness) before the estimator lands on top.
 */
import type { Csr } from './csr';

/** How a centrality vector was produced: exact, a seeded k-pivot sample, or skipped. */
export type BetweennessMethod = 'exact' | `sampled(${number})` | 'skipped-dense';

/** One centrality pass: the two vectors plus how they were produced. */
export interface CentralityStats {
	readonly betweenness: Float64Array;
	readonly closeness: Float64Array;
	readonly method: BetweennessMethod;
}

/** Reused per-pivot buffers, so a pass allocates once and never inside the BFS loop. */
export interface BrandesScratch {
	readonly dist: Int32Array;
	readonly sigma: Float64Array;
	readonly order: Int32Array;
	readonly queue: Int32Array;
	readonly delta: Float64Array;
}

/** RED stub: the scratch buffers land in the GREEN step. */
export function createBrandesScratch(n: number): BrandesScratch {
	return {
		dist: new Int32Array(n),
		sigma: new Float64Array(n),
		order: new Int32Array(n),
		queue: new Int32Array(n),
		delta: new Float64Array(n),
	};
}

/** RED stub: the one-BFS distance/dependency pass lands in the GREEN step. */
export function shortestPathStats(
	csr: Csr,
	_source: number,
	_scratch: BrandesScratch,
): { distanceSum: number; dependencies: Float64Array } {
	return { distanceSum: 0, dependencies: new Float64Array(csr.paths.length) };
}

/** RED stub: the normalized accumulation lands in the GREEN step. */
export function brandesBetweenness(
	csr: Csr,
	_pivots: Int32Array,
	_scratch?: BrandesScratch,
): Float64Array {
	return new Float64Array(csr.paths.length);
}

/** RED stub: the harmonic accumulation lands in the GREEN step. */
export function harmonicCloseness(
	csr: Csr,
	_pivots: Int32Array,
	_scratch?: BrandesScratch,
): Float64Array {
	return new Float64Array(csr.paths.length);
}

/** RED stub: the shared exact/sampled normalization lands in the GREEN step. */
export function normalizeBetweenness(_values: Float64Array, n: number): Float64Array {
	return new Float64Array(n);
}
