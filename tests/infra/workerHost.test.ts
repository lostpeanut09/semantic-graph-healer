import { describe, expect, it, vi } from 'vitest';
import { WorkerHost } from '../../src/infra/workerHost';
import { FakeWorker } from './fakeWorker';

const ZERO_STATS = { nodes: 0, edges: 0, unresolved: 0 };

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
