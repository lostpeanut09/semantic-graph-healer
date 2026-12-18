import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkerHost } from '../../src/infra/workerHost';
import { FakeWorker } from './fakeWorker';

const ZERO_STATS = { nodes: 0, edges: 0, unresolved: 0 };

/** A complete TypedEdge (every required field) that typedEdgeSchema accepts. */
const VALID_EDGE = {
	source: 'a.md',
	target: 'b.md',
	kind: 'explicit',
	confidence: 1,
	linktext: 'b',
	provenance: 'body',
	resolved: true,
} as const;

/** The same edge with confidence 2 - outside the [0,1] bound typedEdgeSchema enforces. */
const INVALID_DELTA = {
	upserts: [{ path: 'a.md', edges: [{ ...VALID_EDGE, confidence: 2 }] }],
	deletes: [],
};

/** Builds a host whose worker is a FakeWorker and whose Blob URL is inert. */
function makeHost() {
	const fake = new FakeWorker('blob:test');
	const revokeObjectUrl = vi.fn();
	const host = new WorkerHost({
		source: 'sgh-analysis-worker',
		create: () => fake as unknown as Worker,
		createObjectUrl: () => 'blob:test',
		revokeObjectUrl,
	});
	return { host, fake, revokeObjectUrl };
}

/** A host whose factory spawns a distinct FakeWorker per call, so recovery is observable. */
function makeRecoverableHost(requestTimeoutMs?: number) {
	const workers: FakeWorker[] = [];
	const revokeObjectUrl = vi.fn();
	let urlCount = 0;
	const host = new WorkerHost({
		source: 'sgh-analysis-worker',
		create: (url) => {
			const worker = new FakeWorker(url);
			workers.push(worker);
			return worker as unknown as Worker;
		},
		createObjectUrl: () => `blob:test-${++urlCount}`,
		revokeObjectUrl,
		...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
	});
	return { host, workers, revokeObjectUrl };
}

describe('WorkerHost', () => {
	it('posts a monotonic id per request and resolves only the matching id', async () => {
		const { host, fake } = makeHost();
		const first = host.request({ kind: 'ping', payload: null });
		const second = host.request({ kind: 'stats', payload: null });
		expect(fake.posted).toEqual([
			{ id: 1, kind: 'ping', payload: null },
			{ id: 2, kind: 'stats', payload: null },
		]);

		let secondSettled = false;
		void second.then(() => {
			secondSettled = true;
		});

		fake.emit({ id: 1, kind: 'ok', stats: ZERO_STATS });
		await expect(first).resolves.toEqual({ id: 1, kind: 'ok', stats: ZERO_STATS });
		await Promise.resolve();
		expect(secondSettled).toBe(false);

		fake.emit({ id: 2, kind: 'ok', stats: ZERO_STATS });
		await expect(second).resolves.toEqual({ id: 2, kind: 'ok', stats: ZERO_STATS });
	});

	it('rejects only the request a malformed response names', async () => {
		const { host, fake } = makeHost();
		const target = host.request({ kind: 'ping', payload: null });
		const other = host.request({ kind: 'ping', payload: null });

		fake.emit({ id: 1, kind: 'ok' }); // missing stats -> parse error for id 1
		await expect(target).rejects.toMatchObject({ kind: 'parse' });

		let otherSettled = false;
		void other.then(
			() => {
				otherSettled = true;
			},
			() => {
				otherSettled = true;
			},
		);
		await Promise.resolve();
		expect(otherSettled).toBe(false);
		host.dispose();
		await expect(other).rejects.toMatchObject({ kind: 'vault' });
	});

	it('ignores a malformed response that carries no numeric id', () => {
		const { host, fake } = makeHost();
		void host.request({ kind: 'ping', payload: null }).catch(() => undefined);
		expect(() => fake.emit({ kind: 'nonsense' })).not.toThrow();
		host.dispose();
	});

	it('rejects an invalid request before any worker is spawned or posted', async () => {
		const workers: FakeWorker[] = [];
		const host = new WorkerHost({
			source: 'sgh-analysis-worker',
			create: (url) => {
				const worker = new FakeWorker(url);
				workers.push(worker);
				return worker as unknown as Worker;
			},
			createObjectUrl: () => 'blob:test',
			revokeObjectUrl: vi.fn(),
		});

		const pending = host.request({ kind: 'apply', payload: INVALID_DELTA });
		// Dispose after capturing the promise so the RED run rejects instead of hanging:
		// today the unvalidated request is posted and only dispose settles it.
		host.dispose();

		const error = await pending.then(
			() => null,
			(reason: unknown) => reason,
		);
		// Asserted as a scalar so a TAP report stays parseable (a multi-line object diff is not).
		expect((error as { kind?: unknown } | null)?.kind).toBe('parse');
		expect(workers).toHaveLength(0);
	});

	it('does not consume an id for a rejected request', async () => {
		const { host, fake } = makeHost();

		// Handled immediately: in RED this request is posted and later resolved.
		const invalid = host.request({ kind: 'apply', payload: INVALID_DELTA }).then(
			() => null,
			(error: unknown) => error,
		);
		const ping = host.request({ kind: 'ping', payload: null });

		// Asserted before awaiting so the RED run fails fast instead of hanging on id 2.
		expect(fake.posted).toEqual([{ id: 1, kind: 'ping', payload: null }]);

		fake.emit({ id: 1, kind: 'ok', stats: ZERO_STATS });
		await expect(ping).resolves.toEqual({ id: 1, kind: 'ok', stats: ZERO_STATS });
		host.dispose();
		await expect(invalid).resolves.toMatchObject({ kind: 'parse' });
	});

	it('posts and resolves a valid apply delta', async () => {
		const { host, fake } = makeHost();
		const delta = { upserts: [{ path: 'a.md', edges: [VALID_EDGE] }], deletes: ['b.md'] };

		const pending = host.request({ kind: 'apply', payload: delta });
		expect(fake.posted).toEqual([{ id: 1, kind: 'apply', payload: delta }]);

		fake.emit({ id: 1, kind: 'ok', stats: ZERO_STATS });
		await expect(pending).resolves.toEqual({ id: 1, kind: 'ok', stats: ZERO_STATS });
	});
});

describe('WorkerHost dispose', () => {
	it('rejects every pending request, terminating and revoking exactly once', async () => {
		const { host, fake, revokeObjectUrl } = makeHost();
		const first = host.request({ kind: 'ping', payload: null });
		const second = host.request({ kind: 'stats', payload: null });

		host.dispose();
		host.dispose();

		await expect(first).rejects.toEqual({ kind: 'vault', message: 'worker disposed' });
		await expect(second).rejects.toEqual({ kind: 'vault', message: 'worker disposed' });
		expect(fake.terminated).toBe(1);
		expect(revokeObjectUrl).toHaveBeenCalledTimes(1);
	});

	it('drops a late response from the previous epoch', async () => {
		const { host, fake } = makeHost();
		const pending = host.request({ kind: 'ping', payload: null });

		host.dispose();
		// The old worker answers after dispose: nothing may resolve.
		expect(() => fake.emit({ id: 1, kind: 'ok', stats: ZERO_STATS })).not.toThrow();
		await expect(pending).rejects.toEqual({ kind: 'vault', message: 'worker disposed' });
	});

	it('rejects requests after dispose instead of spawning a fresh worker', async () => {
		const workers: FakeWorker[] = [];
		const host = new WorkerHost({
			source: 'sgh-analysis-worker',
			create: (url) => {
				const worker = new FakeWorker(url);
				workers.push(worker);
				return worker as unknown as Worker;
			},
			createObjectUrl: () => 'blob:first',
			revokeObjectUrl: vi.fn(),
		});

		void host.request({ kind: 'ping', payload: null }).catch(() => undefined);
		host.dispose();

		// Terminal: a late caller (an in-flight pass after unload) must not resurrect the worker.
		await expect(host.request({ kind: 'ping', payload: null })).rejects.toEqual({
			kind: 'vault',
			message: 'worker disposed',
		});
		expect(workers).toHaveLength(1);
	});

	it('rejects the request when postMessage throws instead of leaving it pending', async () => {
		const host = new WorkerHost({
			source: 'sgh-analysis-worker',
			create: () =>
				({
					postMessage: () => {
						throw new Error('not cloneable');
					},
					terminate: () => undefined,
				}) as unknown as Worker,
			createObjectUrl: () => 'blob:test',
			revokeObjectUrl: vi.fn(),
		});

		await expect(host.request({ kind: 'ping', payload: null })).rejects.toEqual({
			kind: 'vault',
			message: 'not cloneable',
		});
		host.dispose();
	});

	it('rejects pending requests when a message fails to deserialize', async () => {
		const { host, fake } = makeHost();
		const pending = host.request({ kind: 'ping', payload: null });

		fake.messageError();

		await expect(pending).rejects.toEqual({ kind: 'vault', message: 'worker message error' });
	});

	it('rejects every pending request with a vault error on worker error', async () => {
		const { host, fake } = makeHost();
		const first = host.request({ kind: 'ping', payload: null });
		const second = host.request({ kind: 'stats', payload: null });

		fake.fail('boom');

		await expect(first).rejects.toEqual({ kind: 'vault', message: 'boom' });
		await expect(second).rejects.toEqual({ kind: 'vault', message: 'boom' });
	});
});

describe('WorkerHost worker recovery', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('rejects the pending request on a worker error and serves the next from a fresh worker', async () => {
		const { host, workers, revokeObjectUrl } = makeRecoverableHost();
		const pending = host.request({ kind: 'ping', payload: null });
		expect(workers).toHaveLength(1);

		workers[0]!.fail('boom');

		await expect(pending).rejects.toEqual({ kind: 'vault', message: 'boom' });
		expect(workers[0]!.terminated).toBe(1);
		expect(revokeObjectUrl).toHaveBeenCalledWith('blob:test-1');

		// The dead instance is gone: the next request must spawn a replacement.
		const next = host.request({ kind: 'ping', payload: null });
		expect(workers).toHaveLength(2);
		expect(workers[1]!.posted).toEqual([{ id: 2, kind: 'ping', payload: null }]);
		workers[1]!.emit({ id: 2, kind: 'ok', stats: ZERO_STATS });
		await expect(next).resolves.toEqual({ id: 2, kind: 'ok', stats: ZERO_STATS });

		host.dispose();
	});

	it('ignores a late error from the terminated worker', async () => {
		const { host, workers } = makeRecoverableHost();
		const crashed = host.request({ kind: 'ping', payload: null });
		workers[0]!.fail('boom');
		await expect(crashed).rejects.toEqual({ kind: 'vault', message: 'boom' });

		const next = host.request({ kind: 'ping', payload: null });
		const outcome = next.then(
			(response) => response,
			(error: unknown) => error,
		);
		// A queued event from the dead instance must never touch the replacement.
		workers[0]!.fail('late');
		workers[1]?.emit({ id: 2, kind: 'ok', stats: ZERO_STATS });
		await expect(outcome).resolves.toEqual({ id: 2, kind: 'ok', stats: ZERO_STATS });

		host.dispose();
	});

	it('rejects a hung request on the timeout and reuses the slot afterwards', async () => {
		vi.useFakeTimers();
		const { host, workers } = makeRecoverableHost(5000);
		const hung = host.request({ kind: 'ping', payload: null });
		const settled = hung.then(
			() => 'resolved',
			(error: unknown) => error,
		);

		await vi.advanceTimersByTimeAsync(5000);
		// Raced against a settled sentinel so a RED run fails fast instead of hanging.
		await expect(Promise.race([settled, Promise.resolve('pending')])).resolves.toEqual({
			kind: 'vault',
			message: 'worker request timed out',
		});
		expect(workers[0]!.terminated).toBe(0);

		const next = host.request({ kind: 'ping', payload: null });
		expect(workers).toHaveLength(1);
		expect(workers[0]!.posted).toEqual([
			{ id: 1, kind: 'ping', payload: null },
			{ id: 2, kind: 'ping', payload: null },
		]);
		workers[0]!.emit({ id: 2, kind: 'ok', stats: ZERO_STATS });
		await expect(next).resolves.toEqual({ id: 2, kind: 'ok', stats: ZERO_STATS });
		// Both timers are cleared: the timed-out one fired, the answered one settled.
		expect(vi.getTimerCount()).toBe(0);

		host.dispose();
	});

	it('dispose terminates the replacement worker exactly once', async () => {
		const { host, workers } = makeRecoverableHost();
		const crashed = host.request({ kind: 'ping', payload: null });
		workers[0]!.fail('boom');
		await expect(crashed).rejects.toEqual({ kind: 'vault', message: 'boom' });

		const pending = host.request({ kind: 'ping', payload: null });
		host.dispose();
		host.dispose();

		await expect(pending).rejects.toEqual({ kind: 'vault', message: 'worker disposed' });
		expect(workers.map((worker) => worker.terminated)).toEqual([1, 1]);
	});
});
