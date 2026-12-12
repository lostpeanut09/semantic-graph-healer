/**
 * Cooperative yielding for long main-thread batch loops: an 8 ms time budget,
 * `scheduler.yield()` when the platform provides it, `setTimeout(0)` otherwise.
 */

/** Time budget, in milliseconds, one synchronous slice may run before yielding. */
export const TIME_BUDGET_MS = 8;

/** The injectable seams of {@link runChunked}: the budget, a clock and a yield. */
export interface ChunkOptions {
	budgetMs?: number;
	now?: () => number;
	yield?: () => Promise<void>;
}

/**
 * Yields to the main thread: `scheduler.yield()` keeps the continuation at
 * boosted priority where supported (workers included); `setImmediate` is the
 * next-best macrotask where a Node-style loop provides it (Electron desktop,
 * tests) because Windows clamps `setTimeout(0)` to ~15 ms; `setTimeout(0)` is
 * the portable fallback.
 */
export function yieldToMain(): Promise<void> {
	const scheduler = (window as unknown as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
	if (scheduler?.yield) return scheduler.yield();
	const immediate = (window as unknown as { setImmediate?: (callback: () => void) => unknown }).setImmediate;
	if (immediate) {
		return new Promise((resolve) => {
			immediate(resolve);
		});
	}
	return new Promise((resolve) => window.setTimeout(resolve, 0));
}

/**
 * Runs `run` for every item, awaiting a yield whenever the accumulated slice
 * time reaches the budget. The budget, clock and yield are injectable so tests
 * are deterministic and never wait on real time.
 */
export async function runChunked<T>(
	items: readonly T[],
	run: (item: T) => Promise<void> | void,
	{
		budgetMs = TIME_BUDGET_MS,
		now = () => performance.now(),
		yield: yieldFn = yieldToMain,
	}: ChunkOptions = {},
): Promise<void> {
	let sliceStart = now();
	for (const item of items) {
		await run(item);
		if (now() - sliceStart >= budgetMs) {
			await yieldFn();
			sliceStart = now();
		}
	}
}
