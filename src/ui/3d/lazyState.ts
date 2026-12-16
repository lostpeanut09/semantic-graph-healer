/**
 * Eager, test-visible state of the lazy 3D entry.
 *
 * The lazy module (view3dEntry.ts) calls {@link recordLazyEntryEvaluation} at
 * module scope; tests import only eager modules and read the counter. Nothing
 * in the eager graph imports the lazy module, so a counter above zero after
 * merely importing the eager chain would mean the payload leaked into startup.
 * There is deliberately no reset export: a test that could reset the counter
 * could also hide a second evaluation.
 */
let evaluations = 0;

/** Called exactly once per evaluation of the lazy entry module. */
export function recordLazyEntryEvaluation(): void {
	evaluations += 1;
}

/** How many times the lazy entry module has been evaluated in this module graph. */
export function lazyEntryEvaluations(): number {
	return evaluations;
}
