import type { AnalysisOptions, AnalysisReport } from '../core/analysis/types';
import type { DetectionOptions, DetectionReport } from '../core/detection/types';
import type { Result } from '../model/errors';
import type { TypedEdge } from '../model/graph';
import type { NoteFacts } from '../model/noteFacts';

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
 * Detection runs through this same port, so identical code serves both routes.
 */
export interface GraphRunner {
	applyDelta(delta: GraphDelta): Promise<Result<GraphStats>>;
	stats(): Promise<Result<GraphStats>>;
	applyFacts(notes: readonly NoteFacts[]): Promise<Result<GraphStats>>;
	detect(options?: DetectionOptions): Promise<Result<DetectionReport>>;
	/** Runs the whole evidence pass over the current graph, on the same route as detect. */
	analyze(options?: AnalysisOptions): Promise<Result<AnalysisReport>>;
	dispose(): void;
}
