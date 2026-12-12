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
