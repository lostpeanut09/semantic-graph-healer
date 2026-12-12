/**
 * The GraphRunner port over the in-memory analysis core: the below-threshold
 * path, where running inline on the main thread is cheaper than a worker
 * round-trip.
 */
import { ok, type Result } from '../../model/errors';
import type { GraphDelta, GraphRunner, GraphStats } from '../../ports/graphEngine';
import {
	applyDelta as applyDeltaToState,
	createAnalysisState,
	graphStats,
	type AnalysisState,
} from '../../workers/analysisCore';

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

	/** No external resource; kept for port symmetry with the worker runner. */
	dispose(): void {
		// Nothing to release: the state is garbage-collected with the runner.
	}
}
