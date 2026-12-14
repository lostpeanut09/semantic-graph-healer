/**
 * The ranking kernels over the directed CSR: PageRank with dangling-mass
 * redistribution, the deterministic top-share authority cut, and the
 * degree-centrality fallback for near-complete graphs (T-06-02, T-06-03).
 *
 * Everything here is pure and order-fixed: the same CSR yields the same
 * vector bit for bit, and no kernel reaches back into the GraphView.
 */
import { compareCodeUnits } from '../detection/id';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from './constants';
import type { Csr } from './csr';
import type { AuthorityRecord } from './types';

/**
 * Power iteration on the directed CSR with a uniform start.
 *
 * Each iteration redistributes the mass of dangling nodes (out-degree 0)
 * uniformly into a base term, so the vector stays finite and sums to 1 on any
 * graph shape; convergence is the L1 delta below `n * tolerance`, and
 * `maxIterations` is the hard stop that bounds the work on a hostile graph.
 */
export function pageRank(
	csr: Csr,
	constants: AnalysisConstants = DEFAULT_ANALYSIS_CONSTANTS,
): Float64Array {
	const n = csr.paths.length;
	if (n === 0) return new Float64Array(0);
	const { damping, tolerance, maxIterations } = constants.pageRank;

	let rank = new Float64Array(n).fill(1 / n);
	let next = new Float64Array(n);

	for (let iteration = 0; iteration < maxIterations; iteration++) {
		let dangling = 0;
		for (let v = 0; v < n; v++) {
			if (csr.outDegree[v] === 0) dangling += rank[v]!;
		}
		const base = (1 - damping) / n + (damping * dangling) / n;
		next.fill(base);
		for (let v = 0; v < n; v++) {
			const degree = csr.outDegree[v]!;
			if (degree === 0) continue;
			const share = (damping * rank[v]!) / degree;
			for (let edge = csr.offsets[v]!; edge < csr.offsets[v + 1]!; edge++) {
				const target = csr.targets[edge]!;
				next[target] = next[target]! + share;
			}
		}

		let delta = 0;
		for (let v = 0; v < n; v++) delta += Math.abs(next[v]! - rank[v]!);

		const previous = rank;
		rank = next;
		next = previous;
		if (delta < n * tolerance) break;
	}
	return rank;
}

/**
 * The top `max(1, ceil(share * n))` notes by rank, ties broken by path order,
 * each carrying its score rounded to `roundTo` decimals and 1-based position.
 *
 * The cut is shared by the power iteration and the degree fallback, so both
 * produce the same authority shape; rounding happens at this record boundary,
 * never inside a kernel, and the precision is injected like every other tunable.
 */
export function topAuthorities(
	csr: Csr,
	rank: Float64Array,
	share: number,
	roundTo: number = DEFAULT_ANALYSIS_CONSTANTS.roundTo,
): AuthorityRecord[] {
	const count = Math.max(1, Math.ceil(share * csr.paths.length));
	const order = csr.paths.map((_, position) => position);
	order.sort((a, b) => rank[b]! - rank[a]! || compareCodeUnits(csr.paths[a]!, csr.paths[b]!));
	const factor = 10 ** roundTo;
	return order.slice(0, count).map((position, place) => ({
		path: csr.paths[position]!,
		score: Math.round(rank[position]! * factor) / factor,
		rank: place + 1,
	}));
}

/**
 * `(inDegree + outDegree) / 2 / (n - 1)` over the CSR - the undirected degree
 * normalized to 0..1, the O(n + m) alternative to power iteration when the
 * graph is near-complete, where the iteration is edge-bound but degree is
 * linear. A reciprocal pair counts once, so the value can never exceed 1 and a
 * consumer reading it as `pageRank` stays inside PageRank's range. In-degree is
 * counted from the targets array; a graph with at most one note returns zeros
 * instead of dividing by zero.
 */
export function degreeCentrality(csr: Csr): Float64Array {
	const n = csr.paths.length;
	const centrality = new Float64Array(n);
	if (n <= 1) return centrality;
	const inDegree = new Int32Array(n);
	for (let edge = 0; edge < csr.targets.length; edge++) {
		const target = csr.targets[edge]!;
		inDegree[target] = inDegree[target]! + 1;
	}
	for (let v = 0; v < n; v++) centrality[v] = (inDegree[v]! + csr.outDegree[v]!) / 2 / (n - 1);
	return centrality;
}
