/**
 * The one undirected note projection: Louvain and every centrality kernel read
 * the same deduped adjacency, so "neighbour" means one thing across the pass
 * (06-RESEARCH Anti-Patterns: one shared projection).
 */
import type { GraphView } from '../detection/graphView';
import { compareCodeUnits } from '../detection/id';

/** The undirected note projection: deduped neighbours, degrees and the edge count. */
export interface UndirectedProjection {
	readonly adjacency: ReadonlyMap<string, readonly string[]>;
	readonly degree: ReadonlyMap<string, number>;
	readonly edgeCount: number;
}

/**
 * Builds the undirected note-only projection from out + in. `GraphView` already
 * drops self-links and non-note targets, so the union only has to dedupe and
 * sort: every edge then contributes exactly two to the degree sum, and
 * `edgeCount` is the number of distinct undirected pairs.
 */
export function projectUndirected(graph: GraphView): UndirectedProjection {
	const adjacency = new Map<string, readonly string[]>();
	const degree = new Map<string, number>();
	let degreeSum = 0;
	for (const note of graph.sortedNotes) {
		const neighbors = [...new Set([...graph.out(note), ...graph.in(note)])].sort(compareCodeUnits);
		adjacency.set(note, neighbors);
		degree.set(note, neighbors.length);
		degreeSum += neighbors.length;
	}
	return { adjacency, degree, edgeCount: degreeSum / 2 };
}
