/**
 * Node-count-adaptive routing between the inline analysis core and the worker:
 * the small-vault cutoff and the one function that picks a GraphRunner.
 */
import type { GraphRunner } from '../../ports/graphEngine';

/**
 * Node count at or above which analysis runs in the worker instead of inline.
 * 04-CONTEXT.md locks "inline below 2 000 nodes, worker above" as the default.
 */
export const SMALL_VAULT_CUTOFF = 2000;

/**
 * Whether a vault of `noteCount` notes should run its analysis in the worker.
 * A custom `workerThreshold` lets settings override the default cutoff.
 */
export function shouldUseWorker(noteCount: number, workerThreshold = SMALL_VAULT_CUTOFF): boolean {
	return noteCount >= workerThreshold;
}

/** The two GraphRunner factories the router chooses between. */
export interface GraphRunnerFactories {
	createInline: () => GraphRunner;
	createWorker: () => GraphRunner;
}

/**
 * Returns the GraphRunner for `noteCount`: the worker at or above the
 * threshold, the inline runner below it. Both implement the same port, so
 * callers never branch on which one they got.
 */
export function routeGraphRunner(
	noteCount: number,
	factories: GraphRunnerFactories,
	workerThreshold = SMALL_VAULT_CUTOFF,
): GraphRunner {
	return shouldUseWorker(noteCount, workerThreshold)
		? factories.createWorker()
		: factories.createInline();
}

/** Maximum notes per worker message; the cap the batch scaling never exceeds. */
export const MAX_BATCH_SIZE = 500;

/**
 * Notes per batch for a vault of `noteCount` notes.
 * Placeholder: not yet scaled by node count - always returns the cap, so the
 * RED run fails on the planned floor assertions.
 */
export function batchSizeFor(noteCount: number, maxBatchSize = MAX_BATCH_SIZE): number {
	void noteCount;
	return maxBatchSize;
}
