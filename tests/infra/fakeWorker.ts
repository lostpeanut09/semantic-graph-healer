/**
 * Test double for the `Worker` global: records posted messages and counts
 * terminate calls, and lets a test deliver message/error events synchronously.
 * WorkerHost accepts it through its injected factory so no real worker exists.
 */
export class FakeWorker {
	onmessage: ((event: MessageEvent) => void) | null = null;
	onerror: ((event: ErrorEvent) => void) | null = null;
	onmessageerror: ((event: MessageEvent) => void) | null = null;
	readonly posted: unknown[] = [];
	terminated = 0;

	constructor(readonly url: string) {}

	postMessage(message: unknown): void {
		this.posted.push(message);
	}

	terminate(): void {
		this.terminated += 1;
	}

	/** Delivers a message event to the host's handler. */
	emit(data: unknown): void {
		this.onmessage?.({ data } as MessageEvent);
	}

	/** Delivers an error event to the host's handler. */
	fail(message: string): void {
		this.onerror?.({ message } as ErrorEvent);
	}

	/** Delivers a deserialization-failure event to the host's handler. */
	messageError(): void {
		this.onmessageerror?.({} as MessageEvent);
	}
}
