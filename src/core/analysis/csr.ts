/**
 * RED stub for the directed CSR projection (06-01 Task 1): the real one-pass
 * build replaces this body in the GREEN commit.
 */
import type { GraphView } from '../detection/graphView';

/**
 * Integer-index projection of a GraphView: offsets/targets are the CSR arrays,
 * paths is the sorted note list and index maps each path to its position.
 */
export interface Csr {
	/** `n + 1` entries: the target slice of node `v` is `[offsets[v], offsets[v + 1])`. */
	readonly offsets: Int32Array;
	/** One entry per directed logical edge, in the view's sorted neighbor order. */
	readonly targets: Int32Array;
	/** Path to position in `paths`. */
	readonly index: ReadonlyMap<string, number>;
	/** Sorted note paths, position = integer node id. */
	readonly paths: readonly string[];
	/** Out-degree per node, so kernels never re-walk the offsets to count. */
	readonly outDegree: Int32Array;
}

/** RED stub: returns no projection at all. */
export function buildDirectedCsr(_graph: GraphView): Csr {
	return {
		offsets: new Int32Array([0]),
		targets: new Int32Array(0),
		index: new Map(),
		paths: [],
		outDegree: new Int32Array(0),
	};
}
