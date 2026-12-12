import { describe, expect, it } from 'vitest';
import { WorkerHost } from '../../src/infra/workerHost';
import { WorkerGraphRunner } from '../../src/infra/workerGraphRunner';
import { FakeWorker } from './fakeWorker';

const ZERO_STATS = { nodes: 0, edges: 0, unresolved: 0 };

function makeRunner() {
	const fake = new FakeWorker('blob:test');
	const host = new WorkerHost({
		source: 'sgh-analysis-worker',
		create: () => fake as unknown as Worker,
		createObjectUrl: () => 'blob:test',
		revokeObjectUrl: () => undefined,
	});
	return { runner: new WorkerGraphRunner(host), fake, host };
}

describe('WorkerGraphRunner', () => {
	it('maps an ok response to ok(stats)', async () => {
		const { runner, fake } = makeRunner();
		const result = runner.stats();
		fake.emit({ id: 1, kind: 'ok', stats: ZERO_STATS });
		await expect(result).resolves.toEqual({ ok: true, value: ZERO_STATS });
	});

	it('maps an error response to err(error)', async () => {
		const { runner, fake } = makeRunner();
		const result = runner.applyDelta({ upserts: [], deletes: [] });
		fake.emit({ id: 1, kind: 'error', error: { kind: 'vault', message: 'bad delta' } });
		await expect(result).resolves.toEqual({
			ok: false,
			error: { kind: 'vault', message: 'bad delta' },
		});
	});

	it('maps a host rejection to err without throwing', async () => {
		const { runner, host } = makeRunner();
		const result = runner.stats();
		host.dispose();
		await expect(result).resolves.toEqual({
			ok: false,
			error: { kind: 'vault', message: 'worker disposed' },
		});
	});

	it('delegates dispose to the host once and stays terminal', async () => {
		const { runner, fake } = makeRunner();
		// A request first: the host creates the worker lazily, so dispose has something to terminate.
		const inFlight = runner.stats();
		runner.dispose();
		expect(fake.terminated).toBe(1);
		await expect(inFlight).resolves.toEqual({
			ok: false,
			error: { kind: 'vault', message: 'worker disposed' },
		});
		await expect(runner.stats()).resolves.toEqual({
			ok: false,
			error: { kind: 'vault', message: 'worker disposed' },
		});
		runner.dispose();
		expect(fake.terminated).toBe(1);
	});
});
