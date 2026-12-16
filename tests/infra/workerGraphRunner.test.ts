import { describe, expect, it } from 'vitest';
import type { DetectionReport } from '../../src/core/detection/types';
import { WorkerHost } from '../../src/infra/workerHost';
import { WorkerGraphRunner } from '../../src/infra/workerGraphRunner';
import type { NoteFacts } from '../../src/model/noteFacts';
import { FakeWorker } from './fakeWorker';

const ZERO_STATS = { nodes: 0, edges: 0, unresolved: 0 };

const FACTS: NoteFacts = {
	path: 'a.md',
	name: 'a',
	folder: '',
	tags: ['topic'],
	headings: [],
	frontmatter: { multiValueKeys: [], scalars: { title: 'A' } },
	mtime: 1,
};

const REPORT: DetectionReport = {
	findings: [],
	health: { connectivity: 1, linkIntegrity: 1, structure: 1, freshness: 1, densityBand: 'sparse' },
	metrics: [],
	summary: {
		notes: 0,
		edges: 0,
		unresolved: 0,
		maxInDegree: 0,
		maxOutDegree: 0,
		communityCount: 0,
		density: 0,
		densityBand: 'sparse',
	},
	canvas: { canvases: 0, parsed: 0, skipped: [], danglingEdges: 0, findings: [] },
	generatedAt: 7,
	graph: ZERO_STATS,
	factCoverage: { notesWithFacts: 0, totalNotes: 0 },
	detectorErrors: [],
};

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

	it('posts a facts request and maps its ok response', async () => {
		const { runner, fake } = makeRunner();
		const result = runner.applyFacts([FACTS]);
		expect(fake.posted).toEqual([{ id: 1, kind: 'facts', payload: { notes: [FACTS] } }]);
		fake.emit({ id: 1, kind: 'ok', stats: ZERO_STATS });
		await expect(result).resolves.toEqual({ ok: true, value: ZERO_STATS });
	});

	it('maps a detected response to ok(report)', async () => {
		const { runner, fake } = makeRunner();
		const result = runner.detect({ now: 1 });
		expect(fake.posted).toEqual([{ id: 1, kind: 'detect', payload: { options: { now: 1 } } }]);
		fake.emit({ id: 1, kind: 'detected', report: REPORT });
		await expect(result).resolves.toEqual({ ok: true, value: REPORT });
	});

	it('defaults detect options to an empty object', async () => {
		const { runner, fake } = makeRunner();
		const result = runner.detect();
		expect(fake.posted).toEqual([{ id: 1, kind: 'detect', payload: { options: {} } }]);
		fake.emit({ id: 1, kind: 'error', error: { kind: 'vault', message: 'detection exploded' } });
		await expect(result).resolves.toEqual({
			ok: false,
			error: { kind: 'vault', message: 'detection exploded' },
		});
	});

	it('surfaces a malformed detected reply as a typed parse error', async () => {
		const { runner, fake } = makeRunner();
		const result = runner.detect();
		fake.emit({ id: 1, kind: 'detected' });
		const resolved = await result;
		expect(resolved.ok).toBe(false);
		if (resolved.ok) return;
		expect(resolved.error.kind).toBe('parse');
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
