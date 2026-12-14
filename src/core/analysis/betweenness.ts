/**
 * Brandes betweenness and harmonic closeness over the undirected CSR.
 *
 * One BFS per pivot fills distances, shortest-path counts and the dependency
 * accumulator; betweenness and closeness are two reductions over that same
 * traversal, and both share the pivots the planner selects. Everything is
 * iterative with typed arrays: a 100k-note vault never recurses and never
 * allocates inside the pivot loop (T-06-04, T-06-06).
 */
import type { Csr } from './csr';
import type { AnalysisConstants } from './constants';

/**
 * How a centrality vector was produced. Part of the record, never a comment: a
 * sampled score must not be storable where an exact one is required (T-06-05).
 */
export type BetweennessMethod = 'exact' | `sampled(${number})` | 'skipped-dense';

/** One centrality pass: the two vectors plus how they were produced. */
export interface CentralityStats {
	readonly betweenness: Float64Array;
	readonly closeness: Float64Array;
	readonly method: BetweennessMethod;
}

/**
 * Reused per-pivot buffers, so a pass allocates once and never inside the BFS
 * loop. `sigma` is a Float64Array on purpose: shortest-path counts multiply and
 * overflow int32 on adversarial diamonds (a chain of 31 diamonds already
 * exceeds 2^31), and an overflowed ratio is NaN, not a slightly wrong score.
 */
export interface BrandesScratch {
	/** BFS distance per vertex; -1 marks unreached. Reset per pivot. */
	readonly dist: Int32Array;
	/** Number of shortest paths from the pivot per vertex. Reset per pivot. */
	readonly sigma: Float64Array;
	/** Vertices in BFS discovery order, so the accumulation walks them backwards. */
	readonly order: Int32Array;
	/** Ring-buffer queue: an index head pointer, never Array.shift. */
	readonly queue: Int32Array;
	/** Dependency accumulator per vertex; the return value of the BFS pass. */
	readonly delta: Float64Array;
}

/** Allocates the per-pivot buffers once for a graph of `n` notes. */
export function createBrandesScratch(n: number): BrandesScratch {
	return {
		dist: new Int32Array(n),
		sigma: new Float64Array(n),
		order: new Int32Array(n),
		queue: new Int32Array(n),
		delta: new Float64Array(n),
	};
}

/**
 * One Brandes BFS from `source`: fills `scratch.dist`, `scratch.sigma` and
 * `scratch.delta` in place, then returns the distance sum and the dependency
 * vector.
 *
 * The BFS uses a ring-buffer queue with an index head pointer (shift() would be
 * O(n) per pop). The pivot starts with sigma 1, never 0. Accumulation walks the
 * discovery order backwards and pushes `(sigma[v] / sigma[w]) * (1 + delta[w])`
 * into every predecessor `v` with `dist[v] === dist[w] - 1`.
 */
export function shortestPathStats(
	csr: Csr,
	source: number,
	scratch: BrandesScratch,
): { distanceSum: number; dependencies: Float64Array } {
	const { dist, sigma, order, queue, delta } = scratch;
	dist.fill(-1);
	sigma.fill(0);
	delta.fill(0);

	dist[source] = 0;
	sigma[source] = 1;
	queue[0] = source;
	let head = 0;
	let tail = 1;
	let orderLength = 0;

	while (head < tail) {
		const v = queue[head++]!;
		order[orderLength++] = v;
		const nextDistance = dist[v]! + 1;
		for (let edge = csr.offsets[v]!; edge < csr.offsets[v + 1]!; edge++) {
			const w = csr.targets[edge]!;
			if (dist[w] === -1) {
				dist[w] = nextDistance;
				queue[tail++] = w;
			}
			if (dist[w] === nextDistance) sigma[w] = sigma[w]! + sigma[v]!;
		}
	}

	let distanceSum = 0;
	for (let v = 0; v < csr.paths.length; v++) {
		if (dist[v]! > 0) distanceSum += dist[v]!;
	}

	for (let position = orderLength - 1; position >= 0; position--) {
		const w = order[position]!;
		const coefficient = (1 + delta[w]!) / sigma[w]!;
		for (let edge = csr.offsets[w]!; edge < csr.offsets[w + 1]!; edge++) {
			const v = csr.targets[edge]!;
			if (dist[v] === dist[w]! - 1) delta[v] = delta[v]! + sigma[v]! * coefficient;
		}
	}

	return { distanceSum, dependencies: delta };
}

/**
 * The one normalization shared by the exact and the sampled estimator: halve
 * the undirected double count and divide by `((n - 1)(n - 2)) / 2`, so a value
 * means the same thing whatever produced it (06-RESEARCH Pitfall 4). A graph
 * with two notes or fewer has no intermediate vertex: zeros, not a division.
 */
export function normalizeBetweenness(values: Float64Array, n: number): Float64Array {
	const normalized = new Float64Array(n);
	if (n <= 2) return normalized;
	const denominator = (n - 1) * (n - 2);
	for (let v = 0; v < n; v++) normalized[v] = values[v]! / denominator;
	return normalized;
}

/**
 * Brandes betweenness over the given pivots, scaled by `n / k` (1 when every
 * note is a pivot) and normalized by the shared function.
 *
 * The pivots must be sorted (the selector returns them sorted) so float
 * accumulation order is fixed and two runs are bit-identical.
 */
export function brandesBetweenness(
	csr: Csr,
	pivots: Int32Array,
	scratch: BrandesScratch = createBrandesScratch(csr.paths.length),
): Float64Array {
	const n = csr.paths.length;
	const raw = new Float64Array(n);
	if (n === 0 || pivots.length === 0) return normalizeBetweenness(raw, n);

	for (let i = 0; i < pivots.length; i++) {
		const pivot = pivots[i]!;
		const { dependencies } = shortestPathStats(csr, pivot, scratch);
		// The pivot's own accumulator is never part of its betweenness (Brandes
		// excludes the source); every other vertex's dependency is.
		for (let v = 0; v < n; v++) {
			if (v !== pivot) raw[v] = raw[v]! + dependencies[v]!;
		}
	}

	const scale = n / pivots.length;
	for (let v = 0; v < n; v++) raw[v] = raw[v]! * scale;
	return normalizeBetweenness(raw, n);
}

/**
 * Harmonic closeness `(n / k) / (n - 1) * sum 1/d` over the same pivots:
 * `1/d` is summed per reachable vertex and pivot, so a disconnected vault
 * yields a positive score where the textbook formula returns 0 (Q1,
 * Eppstein-Wang). Unreachable targets contribute nothing - never a division
 * by infinity.
 */
export function harmonicCloseness(
	csr: Csr,
	pivots: Int32Array,
	scratch: BrandesScratch = createBrandesScratch(csr.paths.length),
): Float64Array {
	const n = csr.paths.length;
	const closeness = new Float64Array(n);
	if (n <= 1 || pivots.length === 0) return closeness;

	const harmonic = new Float64Array(n);
	for (let i = 0; i < pivots.length; i++) {
		shortestPathStats(csr, pivots[i]!, scratch);
		for (let v = 0; v < n; v++) {
			const distance = scratch.dist[v]!;
			if (distance > 0) harmonic[v] = harmonic[v]! + 1 / distance;
		}
	}

	const scale = n / pivots.length / (n - 1);
	for (let v = 0; v < n; v++) closeness[v] = harmonic[v]! * scale;
	return closeness;
}

/** What the sampled pass is allowed to do: how many pivots and the method tag they imply. */
export interface CentralityPlan {
	readonly pivots: number;
	readonly method: BetweennessMethod;
}

/** RED stub: the Hoeffding union bound lands in the GREEN step. */
export function samplingErrorBound(_k: number, _n: number, _delta: number): number {
	return 0;
}

/** RED stub: the seeded pivot draw lands in the GREEN step. */
export function selectPivots(_n: number, _k: number, _seed: number): Int32Array {
	return new Int32Array(0);
}

/** RED stub: the guard and work-budget planner lands in the GREEN step. */
export function resolveCentralityPlan(
	_n: number,
	_m: number,
	_densityRatio: number,
	_constants: AnalysisConstants,
): CentralityPlan {
	return { pivots: 0, method: 'skipped-dense' };
}
