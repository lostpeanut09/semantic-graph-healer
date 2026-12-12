/**
 * RED-phase placeholder: runs every task immediately, with no serialization.
 * The failing ordering/overlap tests describe the contract the real queue must meet.
 */
export class SerialQueue {
	run<T>(task: () => Promise<T>): Promise<T> {
		return task();
	}

	idle(): Promise<unknown> {
		return Promise.resolve();
	}
}
