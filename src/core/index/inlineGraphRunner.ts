/**
 * The GraphRunner port over the in-memory analysis core: the below-threshold
 * path, where running inline on the main thread is cheaper than a worker
 * round-trip.
 */
import { ok, type Result } from '../../model/errors';
import type { NoteFacts } from '../../model/noteFacts';
import type { GraphDelta, GraphRunner, GraphStats } from '../../ports/graphEngine';
import {
	analyzeInState,
	applyDelta as applyDeltaToState,
	applyFactsToState,
	createAnalysisState,
	detectInState,
	graphStats,
	type AnalysisState,
} from '../../workers/analysisCore';
import type { AnalysisOptions, AnalysisReport } from '../analysis/types';
import type { DetectionOptions, DetectionReport } from '../detection/types';

/** GraphRunner over one AnalysisState; every call is async to match the port. */
export class InlineGraphRunner implements GraphRunner {
	private readonly state: AnalysisState = createAnalysisState();

	/** Applies one batch of graph changes and resolves with the updated stats. */
	applyDelta(delta: GraphDelta): Promise<Result<GraphStats>> {
		return Promise.resolve(ok(applyDeltaToState(this.state, delta)));
	}

	/** Resolves with the current O(1) graph counters. */
	stats(): Promise<Result<GraphStats>> {
		return Promise.resolve(ok(graphStats(this.state)));
	}

	/** Applies note facts beside the adjacency maps; the counters do not move. */
	applyFacts(notes: readonly NoteFacts[]): Promise<Result<GraphStats>> {
		return Promise.resolve(ok(applyFactsToState(this.state, notes)));
	}

	/** Runs the same detection path as the worker's detect handler, inline. */
	detect(options?: DetectionOptions): Promise<Result<DetectionReport>> {
		return Promise.resolve(ok(detectInState(this.state, options)));
	}

	/** Runs the same analysis path as the worker's analyze handler, inline. */
	analyze(options?: AnalysisOptions): Promise<Result<AnalysisReport>> {
		return Promise.resolve(ok(analyzeInState(this.state, options)));
	}

	/** No external resource; kept for port symmetry with the worker runner. */
	dispose(): void {
		// Nothing to release: the state is garbage-collected with the runner.
	}
}
