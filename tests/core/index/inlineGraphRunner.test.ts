import { describe, expect, it, vi } from 'vitest';
import { InlineGraphRunner } from '../../../src/core/index/inlineGraphRunner';
import { routeGraphRunner } from '../../../src/core/index/thresholds';
import { ok } from '../../../src/model/errors';
import type { TypedEdge } from '../../../src/model/graph';
import type { NoteFacts } from '../../../src/model/noteFacts';
import type { GraphRunner, GraphStats } from '../../../src/ports/graphEngine';

const emptyStats: GraphStats = { nodes: 0, edges: 0, unresolved: 0 };

const edge = (over: Partial<TypedEdge> = {}): TypedEdge => ({
	source: 'a.md',
	target: 'b.md',
	kind: 'explicit',
	confidence: 1,
	linktext: 'b',
	provenance: 'body',
	resolved: true,
	...over,
});

const facts = (path: string, over: Partial<NoteFacts> = {}): NoteFacts => ({
	path,
	name: path.replace(/\.md$/, ''),
	folder: '',
	tags: [],
	frontmatter: { multiValueKeys: [], scalars: {} },
	mtime: 1,
	...over,
	headings: over.headings ?? [],
});

/** A stand-in worker runner: the routing tests only care which factory ran. */
const workerRunner = (): GraphRunner => ({
	applyDelta: () => Promise.resolve(ok(emptyStats)),
	stats: () => Promise.resolve(ok(emptyStats)),
	applyFacts: vi.fn(() => Promise.resolve(ok(emptyStats))),
	detect: vi.fn(() => new InlineGraphRunner().detect()),
	analyze: vi.fn(() => new InlineGraphRunner().analyze()),
	dispose: () => {
		// no-op double
	},
});

describe('routeGraphRunner', () => {
	it('routes 1999 notes to the inline runner only', () => {
		const inline = new InlineGraphRunner();
		const createInline = vi.fn(() => inline);
		const createWorker = vi.fn(workerRunner);

		expect(routeGraphRunner(1999, { createInline, createWorker })).toBe(inline);
		expect(createInline).toHaveBeenCalledTimes(1);
		expect(createWorker).not.toHaveBeenCalled();
	});

	it('routes 2000 notes to the worker only', () => {
		const worker = workerRunner();
		const createInline = vi.fn(() => new InlineGraphRunner());
		const createWorker = vi.fn(() => worker);

		expect(routeGraphRunner(2000, { createInline, createWorker })).toBe(worker);
		expect(createWorker).toHaveBeenCalledTimes(1);
		expect(createInline).not.toHaveBeenCalled();
	});

	it('routes 2001 notes to the worker only', () => {
		const worker = workerRunner();
		const createInline = vi.fn(() => new InlineGraphRunner());
		const createWorker = vi.fn(() => worker);

		expect(routeGraphRunner(2001, { createInline, createWorker })).toBe(worker);
		expect(createWorker).toHaveBeenCalledTimes(1);
		expect(createInline).not.toHaveBeenCalled();
	});

	it('honours a custom worker threshold', () => {
		const worker = workerRunner();
		const createInline = vi.fn(() => new InlineGraphRunner());
		const createWorker = vi.fn(() => worker);

		expect(routeGraphRunner(10, { createInline, createWorker }, 10)).toBe(worker);
		expect(createWorker).toHaveBeenCalledTimes(1);
	});
});

describe('InlineGraphRunner', () => {
	it('applies a delta through the routed runner with the same stats as the core', async () => {
		const routed = routeGraphRunner(10, {
			createInline: () => new InlineGraphRunner(),
			createWorker: () => {
				throw new Error('worker factory must not be used below the threshold');
			},
		});
		const delta = {
			upserts: [{ path: 'a.md', edges: [edge(), edge({ target: null, resolved: false })] }],
			deletes: [],
		};

		const direct = await new InlineGraphRunner().applyDelta(delta);
		expect(await routed.applyDelta(delta)).toEqual(direct);
		// The core counts every edge, resolved or not (analysisCore.test.ts pins this).
		expect(direct).toEqual(ok({ nodes: 1, edges: 2, unresolved: 1 }));
	});

	it('reports stats after the delta and disposes without a resource', async () => {
		const runner = new InlineGraphRunner();
		await runner.applyDelta({ upserts: [{ path: 'a.md', edges: [edge()] }], deletes: [] });

		await expect(runner.stats()).resolves.toEqual(ok({ nodes: 1, edges: 1, unresolved: 0 }));
		expect(() => runner.dispose()).not.toThrow();
	});

	it('applies facts without moving the counters and detects the same graph inline', async () => {
		const runner = new InlineGraphRunner();
		await runner.applyDelta({ upserts: [{ path: 'lonely.md', edges: [] }], deletes: [] });

		await expect(runner.applyFacts([facts('lonely.md', { tags: ['draft'] })])).resolves.toEqual(
			ok({ nodes: 1, edges: 0, unresolved: 0 }),
		);
		const detected = await runner.detect({ now: 5 });
		expect(detected.ok).toBe(true);
		if (!detected.ok) return;
		expect(detected.value.findings.map((finding) => finding.kind)).toContain('orphan');
		// The injected clock reaches the report, so both routes are reproducible.
		expect(detected.value.generatedAt).toBe(5);
		expect(detected.value.factCoverage).toEqual({ notesWithFacts: 1, totalNotes: 1 });
	});
});
