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
import { mulberry32 } from './random';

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
 * Float64 overflows much later, and `shortestPathStats` rescales sigma before
 * it can reach Infinity.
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
 * Sigma is rescaled by this factor whenever one path count crosses it. Only the
 * ratios `sigma[v] / sigma[w]` between adjacent BFS layers are ever consumed,
 * and a uniform scale factor cancels from every ratio, so the estimator stays
 * exact while the raw counts stay finite (Float64 overflows near 2^1024).
 */
const SIGMA_RESCALE_THRESHOLD = 1e300;

/**
 * One Brandes BFS from `source`: fills `scratch.dist`, `scratch.sigma` and
 * `scratch.delta` in place, then returns the distance sum and the dependency
 * vector.
 *
 * The BFS uses a ring-buffer queue with an index head pointer (shift() would be
 * O(n) per pop). The pivot starts with sigma 1, never 0. Accumulation walks the
 * discovery order backwards and pushes `(sigma[v] / sigma[w]) * (1 + delta[w])`
 * into every predecessor `v` with `dist[v] === dist[w] - 1`.
 *
 * Path counts multiply per diamond and would reach Infinity on a long enough
 * chain, poisoning every later ratio with Infinity * 0 = NaN; whenever one count
 * crosses {@link SIGMA_RESCALE_THRESHOLD} the whole vector is divided by it,
 * which leaves every ratio unchanged. That scale can push the earliest layers
 * below the smallest subnormal, so a zero sigma contributes nothing rather than
 * dividing by zero, and the `dist[v] >= 0` guard keeps unreached vertices
 * (dist -1) out of the source's accumulation.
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
			if (dist[w] === nextDistance) {
				sigma[w] = sigma[w]! + sigma[v]!;
				// Keep every ratio exact: a uniform divisor cancels from
				// sigma[v] / sigma[w], and the vector never reaches Infinity.
				if (sigma[w]! > SIGMA_RESCALE_THRESHOLD) {
					for (let index = 0; index < sigma.length; index++) {
						sigma[index] = sigma[index]! / SIGMA_RESCALE_THRESHOLD;
					}
				}
			}
		}
	}

	let distanceSum = 0;
	for (let v = 0; v < csr.paths.length; v++) {
		if (dist[v]! > 0) distanceSum += dist[v]!;
	}

	for (let position = orderLength - 1; position >= 0; position--) {
		const w = order[position]!;
		// A rescaled-away sigma is 0: then no shortest path routes through this
		// vertex at Float64 precision, so it contributes nothing instead of
		// dividing by zero.
		const coefficient = sigma[w]! > 0 ? (1 + delta[w]!) / sigma[w]! : 0;
		for (let edge = csr.offsets[w]!; edge < csr.offsets[w + 1]!; edge++) {
			const v = csr.targets[edge]!;
			// dist[v] >= 0 matters: on the source (dist 0) the -1 test would
			// otherwise match unreached vertices, whose sigma is 0.
			if (dist[v]! >= 0 && dist[v] === dist[w]! - 1) {
				delta[v] = delta[v]! + sigma[v]! * coefficient;
			}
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

/**
 * The Hoeffding union bound on one vertex's normalized betweenness error at
 * `k` sampled pivots: each per-pivot dependency lies in `[0, n - 1]`, so with
 * probability at least `1 - delta`,
 * `|estimate - truth| <= n / (n - 2) * sqrt(ln(2n/delta) / (2k))` - the scale
 * of the shipped estimator `(n/k) * sum(delta_s) / ((n - 1)(n - 2))`, not of a
 * per-pivot mean (union bound over n vertices). Loose but checkable - it is
 * what makes "sampling within error bound" a test rather than a hope.
 */
export function samplingErrorBound(k: number, n: number, delta: number): number {
	// No intermediate vertex exists at two notes or fewer: zeros, not a division.
	if (n <= 2) return 0;
	// No pivots means no information: the honest bound is unbounded, not zero.
	if (k <= 0) return Number.POSITIVE_INFINITY;
	return (n / (n - 2)) * Math.sqrt(Math.log((2 * n) / delta) / (2 * k));
}

/**
 * Draws `min(n, k)` distinct pivot indices with a seeded partial Fisher-Yates
 * (mulberry32), then sorts them ascending: the same seed yields the same pivots
 * and float accumulation order is fixed (Pitfall 3).
 */
export function selectPivots(n: number, k: number, seed: number): Int32Array {
	const count = Math.max(0, Math.min(n, Math.floor(k)));
	const pool = new Int32Array(n);
	for (let position = 0; position < n; position++) pool[position] = position;
	const random = mulberry32(seed);
	for (let draw = 0; draw < count; draw++) {
		const swap = draw + Math.floor(random() * (n - draw));
		const held = pool[draw]!;
		pool[draw] = pool[swap]!;
		pool[swap] = held;
	}
	const pivots = pool.slice(0, count);
	// TypedArray.sort is numeric by default.
	pivots.sort();
	return pivots;
}

/**
 * Decides what the centrality pass may do (T-06-04). Above the density guard
 * the pass is skipped entirely; at or below the exact threshold every note is
 * a pivot (the agreed budget - the work cap exists to bound the *sampled*
 * pass, not to demote the exact one); above it the pivot cap applies, and the
 * work budget `pivots * (n + m)` cuts k deterministically when exceeded.
 */
export function resolveCentralityPlan(
	n: number,
	m: number,
	densityRatio: number,
	constants: AnalysisConstants,
): CentralityPlan {
	const { exactThreshold, pivotCap, densityGuard, workBudget } = constants.centrality;
	if (densityRatio > densityGuard) return { pivots: 0, method: 'skipped-dense' };
	if (n <= exactThreshold) return { pivots: n, method: 'exact' };
	let pivots = Math.min(n, pivotCap);
	if (pivots * (n + m) > workBudget) {
		pivots = Math.max(1, Math.floor(workBudget / Math.max(n + m, 1)));
	}
	return { pivots, method: `sampled(${pivots})` };
}
