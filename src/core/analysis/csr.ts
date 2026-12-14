/**
 * Directed CSR projection: the one integer-index form every analysis kernel
 * reads. Built once per analysis pass from the note-only GraphView, so no
 * kernel does a Map lookup or a string hash inside its inner loop
 * (06-RESEARCH Pattern 2, Pitfall 2).
 */
import type { GraphView } from '../detection/graphView';
import type { UndirectedProjection } from './projection';

/** Integer-index projection of a GraphView: adjacency as typed arrays. */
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

/**
 * Projects `graph.sortedNotes` (already sorted by code units) into CSR arrays
 * in one pass per node: offsets are non-decreasing and end at the target
 * count, targets keep the view's sorted neighbor order, and outDegree is the
 * per-node slice length so kernels never subtract offsets.
 *
 * A neighbor missing from the index is skipped rather than written as
 * position 0: the view promises note-only targets, and a silent 0 would
 * fabricate an edge to the first note if that promise ever broke.
 */
export function buildDirectedCsr(graph: GraphView): Csr {
	const paths = graph.sortedNotes;
	const n = paths.length;
	const index = new Map<string, number>();
	for (let v = 0; v < n; v++) index.set(paths[v]!, v);

	const outDegree = new Int32Array(n);
	const offsets = new Int32Array(n + 1);
	for (let v = 0; v < n; v++) {
		let count = 0;
		for (const target of graph.out(paths[v]!)) {
			if (index.has(target)) count += 1;
		}
		outDegree[v] = count;
		offsets[v + 1] = offsets[v]! + count;
	}

	const targets = new Int32Array(offsets[n]!);
	for (let v = 0; v < n; v++) {
		let cursor = offsets[v]!;
		for (const neighbour of graph.out(paths[v]!)) {
			const position = index.get(neighbour);
			if (position === undefined) continue;
			targets[cursor++] = position;
		}
	}

	return { offsets, targets, index, paths, outDegree };
}

/** RED stub: the symmetric undirected build lands in the GREEN step. */
export function buildUndirectedCsr(graph: GraphView, _projection?: UndirectedProjection): Csr {
	return buildDirectedCsr(graph);
}
