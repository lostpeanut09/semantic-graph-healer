/**
 * Promise-chain mutex. Every structural-cache mutation and IndexedDB write batch runs
 * through `run()`, strictly one task at a time in FIFO order (04-CONTEXT locked decision,
 * 04-RESEARCH Pattern 4): an IndexedDB transaction auto-commits once control returns to
 * the event loop, so two writers interleaving would corrupt persisted rows.
 */
export class SerialQueue {
	private tail: Promise<unknown> = Promise.resolve();

	/**
	 * Enqueue `task` behind every previously submitted task and return its own result.
	 * The chain subscribes to both settle paths (`.then(task, task)`) so a rejected
	 * predecessor still runs the next task instead of poisoning the queue (T-04-03).
	 */
	run<T>(task: () => Promise<T>): Promise<T> {
		const result = this.tail.then(task, task);
		// The tail never carries a rejection forward - callers observe it on `result`.
		this.tail = result.catch(() => undefined);
		return result;
	}

	/** Settles once every task submitted so far has settled, rejections included. */
	idle(): Promise<unknown> {
		return this.tail;
	}
}
