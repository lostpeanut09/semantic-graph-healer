import '@vitest/web-worker';
import { afterEach, describe, expect, it } from 'vitest';
import { InlineGraphRunner } from '../../src/core/index/inlineGraphRunner';
import type { DetectionOptions, DetectionReport } from '../../src/core/detection/types';
import type { TypedEdge } from '../../src/model/graph';
import type { NoteFacts } from '../../src/model/noteFacts';

/**
 * The differential gate for the detection route: the same delta, facts and
 * options sent through the inline runner and through a real Worker over
 * analysis.worker.ts must produce deep-equal reports - the proof that the port
 * serves one detector code path, not two.
 */

const workerUrl = new URL('../../src/workers/analysis.worker.ts', import.meta.url);
let worker: Worker | null = null;

function startWorker(): Worker {
	worker = new Worker(workerUrl);
	return worker;
}

/** Posts a message and resolves with the first reply. */
function ask(target: Worker, message: unknown): Promise<unknown> {
	return new Promise((resolve) => {
		target.onmessage = (event: MessageEvent) => resolve(event.data);
		target.postMessage(message);
	});
}

const edge = (over: Partial<TypedEdge> = {}): TypedEdge => ({
	source: 'hub.md',
	target: 'leaf.md',
	kind: 'explicit',
	confidence: 1,
	linktext: 'leaf',
	provenance: 'body',
	resolved: true,
	...over,
});

const delta = {
	upserts: [
		{ path: 'hub.md', edges: [edge()] },
		{ path: 'leaf.md', edges: [] },
		{ path: 'orphan.md', edges: [] },
	],
	deletes: [],
};

const facts: NoteFacts[] = [
	{
		path: 'hub.md',
		name: 'hub',
		folder: '',
		tags: ['moc'],
		headings: [],
		frontmatter: { multiValueKeys: [{ key: 'aliases', values: ['Hub'] }], scalars: { title: 'Hub' } },
		mtime: 10,
	},
	{
		path: 'orphan.md',
		name: 'orphan',
		folder: 'notes',
		tags: ['#draft'],
		headings: [],
		frontmatter: { multiValueKeys: [], scalars: { status: 'draft' } },
		mtime: 11,
	},
];

// Every stamp is injected: the report carries no wall-clock value, so the two routes are comparable.
const options: DetectionOptions = {
	now: 1_700_000_000_000,
	analyzedAt: 1_699_999_000_000,
	lastMetadataEventAt: null,
	cycleScope: 'vault',
	orphanEdgeFilter: 'all',
};

afterEach(() => {
	worker?.terminate();
	worker = null;
});

describe('detection differential: inline vs worker', () => {
	it('produces deep-equal reports for the same delta, facts and options', async () => {
		const inline = new InlineGraphRunner();
		await inline.applyDelta(delta);
		await inline.applyFacts(facts);
		const inlineResult = await inline.detect(options);
		expect(inlineResult.ok).toBe(true);
		if (!inlineResult.ok) return;

		const target = startWorker();
		await ask(target, { id: 1, kind: 'apply', payload: delta });
		await ask(target, { id: 2, kind: 'facts', payload: { notes: facts } });
		const reply = (await ask(target, { id: 3, kind: 'detect', payload: { options } })) as {
			id: number;
			kind: string;
			report: DetectionReport;
		};

		expect(reply.kind).toBe('detected');
		expect(reply.report).toEqual(inlineResult.value);
		// The report is substantive: an orphan finding plus the facts that reached the context.
		expect(reply.report.findings.map((finding) => finding.kind)).toContain('orphan');
		expect(reply.report.factCoverage).toEqual({ notesWithFacts: 2, totalNotes: 3 });
	});
});
