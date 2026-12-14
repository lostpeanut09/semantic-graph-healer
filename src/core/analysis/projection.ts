/**
 * The one undirected note projection: Louvain and every centrality kernel read
 * the same deduped adjacency, so "neighbour" means one thing across the pass
 * (06-RESEARCH Anti-Patterns: one shared projection).
 */
import type { GraphView } from '../detection/graphView';

/** The undirected note projection: deduped neighbours, degrees and the edge count. */
export interface UndirectedProjection {
	readonly adjacency: ReadonlyMap<string, readonly string[]>;
	readonly degree: ReadonlyMap<string, number>;
	readonly edgeCount: number;
}

/** RED stub: the real projection is written in the GREEN step. */
export function projectUndirected(_graph: GraphView): UndirectedProjection {
	return { adjacency: new Map(), degree: new Map(), edgeCount: 0 };
}
