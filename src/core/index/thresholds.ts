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
 * Notes per batch for a vault of `noteCount` notes: one per 200 notes, floored
 * at 50 and capped by `maxBatchSize`. Non-finite and negative counts clamp to
 * the floor, so the function is total for any number. The cap itself is clamped
 * to at least 1: `maxBatchSize` comes from hand-editable `data.json`, and a
 * zero or negative batch size would make the pass loop never advance.
 */
export function batchSizeFor(noteCount: number, maxBatchSize = MAX_BATCH_SIZE): number {
	const cap = Number.isFinite(maxBatchSize) ? Math.max(1, Math.floor(maxBatchSize)) : MAX_BATCH_SIZE;
	const scaled = Number.isFinite(noteCount) ? Math.ceil(noteCount / 200) : 50;
	return Math.min(cap, Math.max(50, scaled));
}
