import type { Result } from '../model/errors';
import type { TypedEdge } from '../model/graph';

/** One batch of graph changes: notes to (re)index and notes to drop. */
export interface GraphDelta {
	upserts: Array<{ path: string; edges: TypedEdge[] }>;
	deletes: string[];
}

/** O(1) graph counters maintained by the analysis core. */
export interface GraphStats {
	nodes: number;
	edges: number;
	unresolved: number;
}

/**
 * The main-thread face of the analysis worker (implemented by the worker host
 * in a later plan): every call is async because it crosses the worker boundary.
 */
export interface GraphRunner {
	applyDelta(delta: GraphDelta): Promise<Result<GraphStats>>;
	stats(): Promise<Result<GraphStats>>;
	dispose(): void;
}
