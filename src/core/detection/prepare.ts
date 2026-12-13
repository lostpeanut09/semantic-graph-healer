/**
 * Shared derived indexes, computed once per detection pass so several detectors
 * do not each walk the graph.
 */
import type { GraphView } from './graphView';

/** Indexes several detectors share, computed in one pass over the view. */
export interface DerivedIndexes {
	readonly sortedNotes: readonly string[];
	readonly outDegree: ReadonlyMap<string, number>;
	readonly inDegree: ReadonlyMap<string, number>;
}

/**
 * Fills the shared degree maps from the view's cached adjacency in one pass.
 *
 * SCCs, connected components and articulation points join this module in 05-06.
 */
export function prepareDerived(graph: GraphView): DerivedIndexes {
	const outDegree = new Map<string, number>();
	const inDegree = new Map<string, number>();
	for (const path of graph.sortedNotes) {
		outDegree.set(path, graph.outDegree(path));
		inDegree.set(path, graph.inDegree(path));
	}
	return { sortedNotes: graph.sortedNotes, outDegree, inDegree };
}
