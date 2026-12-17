import { describe, expect, it } from 'vitest';
import { InlineGraphRunner } from '../../src/core/index/inlineGraphRunner';
import { initialIndexState } from '../../src/core/index/indexState';
import { WorkerHost } from '../../src/infra/workerHost';
import { WorkerGraphRunner } from '../../src/infra/workerGraphRunner';
import type { NoteFacts } from '../../src/model/noteFacts';
import type { TypedEdge } from '../../src/model/graph';
import type { IMetadataSource } from '../../src/ports/metadataSource';
import type { GraphRunner } from '../../src/ports/graphEngine';
import { ANALYSIS_REPORT_EVENT, DetectionService } from '../../src/services/detectionService';
import {
	createAnalysisState,
	handleRequest,
	type AnalysisState,
} from '../../src/workers/analysisCore';
import type { ParsedRequest } from '../../src/workers/workerProtocol';
import { FakeWorker } from '../infra/fakeWorker';

/**
 * analysisPipeline.test.ts - the analysis tracer's end-to-end proof: the same
 * synthetic vault flows through the inline runner and through the worker route
 * (real protocol parsing over a fake transport) into deep-equal reports, and
 * the service exposes the pass after the index idles.
 */

/** Pinned clock: both routes must report the same generatedAt. */
const NOW = Date.parse('2026-12-14T12:00:00.000Z');

/** An adapter-shaped resolved edge with every field defaulted. */
function edge(source: string, target: string | null, over: Partial<TypedEdge> = {}): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target ?? 'missing',
		provenance: 'body',
		resolved: target !== null,
		...(target === null ? { unresolvedKind: 'doc' as const } : {}),
		...over,
	};
}

function facts(path: string): NoteFacts {
	const slash = path.lastIndexOf('/');
	return {
		path,
		name: path.slice(slash + 1).replace(/\.md$/, ''),
		folder: slash === -1 ? '' : path.slice(0, slash),
		tags: [],
		headings: [],
		frontmatter: { multiValueKeys: [], scalars: {} },
		mtime: 1,
	};
}

const PATHS = Array.from({ length: 12 }, (_, i) => `notes/n${String(i).padStart(2, '0')}.md`);

/**
 * A twelve-note vault: a ring, one chord and one dangling edge. Thirteen
 * logical edges over 132 possible ordered pairs stays below the 0.1 density
 * guard, so the report exercises power iteration rather than the fallback.
 */
function vaultEntries(): (readonly [string, readonly TypedEdge[]])[] {
	return PATHS.map(
		(path, i) =>
			[
				path,
				[
					edge(path, PATHS[(i + 1) % PATHS.length]!),
					...(i === 0 ? [edge(path, PATHS[5]!), edge(path, null)] : []),
				],
			] as const,
	);
}

function vaultDelta() {
	return {
		upserts: vaultEntries().map(([path, edges]) => ({ path, edges: [...edges] })),
		deletes: [],
	};
}

/** The worker route over the fake transport: the host parses, the core answers. */
function makeWorkerRunner() {
	const fake = new FakeWorker('blob:test');
	const host = new WorkerHost({
		source: 'sgh-analysis-worker',
		create: () => fake as unknown as Worker,
		createObjectUrl: () => 'blob:test',
		revokeObjectUrl: () => undefined,
	});
	return { runner: new WorkerGraphRunner(host), fake, host, state: createAnalysisState() };
}

/**
 * Answers the request `pending` just posted through the real worker core, so
 * the response crosses the same host-side validation a real worker's would.
 */
function roundTrip<T>(fake: FakeWorker, state: AnalysisState, pending: Promise<T>): Promise<T> {
	const request = fake.posted[fake.posted.length - 1];
	fake.emit(handleRequest(state, request as ParsedRequest));
	return pending;
}

describe('analysis pipeline', () => {
	it('returns deep-equal reports from the inline and the worker route', async () => {
		const inline = new InlineGraphRunner();
		const { runner: worker, fake, state } = makeWorkerRunner();
		const delta = vaultDelta();
		const noteFacts = PATHS.map(facts);

		await inline.applyDelta(delta);
		await inline.applyFacts(noteFacts);
		await roundTrip(fake, state, worker.applyDelta(delta));
		await roundTrip(fake, state, worker.applyFacts(noteFacts));

		const inlineReport = await inline.analyze({ now: NOW });
		const workerReport = await roundTrip(fake, state, worker.analyze({ now: NOW }));

		expect(inlineReport.ok && workerReport.ok).toBe(true);
		if (!inlineReport.ok || !workerReport.ok) return;
		expect(inlineReport.value.summary.pageRankMethod).toBe('power-iteration');
		expect(inlineReport.value.summary.generatedAt).toBe(NOW);
		expect(inlineReport.value.authorities.length).toBeGreaterThan(0);
		expect(inlineReport.value).toStrictEqual(workerReport.value);
	});

	it('resolves a malformed analyzed response as a typed parse error, not a throw', async () => {
		const { runner, fake } = makeWorkerRunner();

		const pending = runner.analyze();
		expect(fake.posted).toEqual([{ id: 1, kind: 'analyze', payload: { options: {} } }]);
		fake.emit({ id: 1, kind: 'analyzed' });

		await expect(pending).resolves.toMatchObject({ ok: false, error: { kind: 'parse' } });
	});

	it('backfills note facts before analyze, exactly like run', async () => {
		const inline = new InlineGraphRunner();
		await inline.applyDelta(vaultDelta());
		const order: string[] = [];
		const runner: GraphRunner = {
			applyDelta: (delta) => inline.applyDelta(delta),
			stats: () => inline.stats(),
			applyFacts: (batch) => {
				order.push('facts');
				return inline.applyFacts(batch);
			},
			detect: (options) => inline.detect(options),
			analyze: (options) => {
				order.push('analyze');
				return inline.analyze(options);
			},
			dispose: () => inline.dispose(),
		};
		const source: IMetadataSource = {
			edgesForPath: () => ({ ok: true, value: [] }),
			factsForPath: (path) => ({ ok: true, value: facts(path) }),
			dirtyPaths: new Set(),
			drainDirtyPaths: () => [],
		};
		const service = new DetectionService({
			runner,
			source,
			canvas: { readAll: () => Promise.resolve({ canvases: [], skipped: [] }) },
			index: {
				whenIdle: () => Promise.resolve(),
				getIndexState: () => initialIndexState(),
				drainChangedPaths: () => [],
			},
			files: () => [...PATHS],
			now: () => NOW,
		});

		const result = await service.analyze({ now: NOW });

		expect(result.ok).toBe(true);
		expect(order).toEqual(['facts', 'analyze']);
	});

	it('runs DetectionService.analyze exclusively after the index idles', async () => {
		const inline = new InlineGraphRunner();
		await inline.applyDelta(vaultDelta());
		const calls: string[] = [];
		const service = new DetectionService({
			runner: inline,
			source: { factsForPath: () => ({ ok: false, error: { kind: 'not_found', path: '' } }) } as never,
			canvas: { readAll: () => Promise.resolve({ canvases: [], skipped: [] }) },
			index: {
				whenIdle: () => {
					calls.push('idle');
					return Promise.resolve();
				},
				getIndexState: () => initialIndexState(),
				runExclusive: <T>(work: () => Promise<T>): Promise<T> => {
					calls.push('exclusive');
					return work();
				},
			},
			files: () => [],
			now: () => NOW,
		});

		const result = await service.analyze({ now: NOW });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.summary.notes).toBe(12);
		// Two idle checks bracket the facts backfill, exactly like run().
		expect(calls).toEqual(['idle', 'idle', 'exclusive']);
	});
});

describe('analysis report transport', () => {
	/** A service over the given runner: the same synthetic vault, the same fake index. */
	function makeService(runner: GraphRunner): DetectionService {
		return new DetectionService({
			runner,
			source: {
				edgesForPath: () => ({ ok: true, value: [] }),
				factsForPath: (path) => ({ ok: true, value: facts(path) }),
				dirtyPaths: new Set(),
				drainDirtyPaths: () => [],
			},
			canvas: { readAll: () => Promise.resolve({ canvases: [], skipped: [] }) },
			index: {
				whenIdle: () => Promise.resolve(),
				getIndexState: () => initialIndexState(),
				drainChangedPaths: () => [],
			},
			files: () => [...PATHS],
			now: () => NOW,
		});
	}

	it('publishes the analysis report once and keeps it for late subscribers', async () => {
		const inline = new InlineGraphRunner();
		await inline.applyDelta(vaultDelta());
		const service = makeService(inline);
		const received: unknown[] = [];
		service.addEventListener(ANALYSIS_REPORT_EVENT, (event) =>
			received.push((event as CustomEvent).detail),
		);
		expect(service.getLastAnalysisReport()).toBeNull();

		const result = await service.analyze({ now: NOW });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(received).toHaveLength(1);
		// The event carries the returned report itself: no clone, no re-wrap.
		expect(received[0]).toBe(result.value);
		expect(service.getLastAnalysisReport()).toBe(result.value);
	});

	it('publishes nothing when the analysis pass fails', async () => {
		const inline = new InlineGraphRunner();
		const failing: GraphRunner = {
			applyDelta: (delta) => inline.applyDelta(delta),
			stats: () => inline.stats(),
			applyFacts: (batch) => inline.applyFacts(batch),
			detect: (options) => inline.detect(options),
			analyze: () => Promise.resolve({ ok: false, error: { kind: 'not_found', path: 'notes/n00.md' } }),
			dispose: () => inline.dispose(),
		};
		const service = makeService(failing);
		const received: unknown[] = [];
		service.addEventListener(ANALYSIS_REPORT_EVENT, (event) =>
			received.push((event as CustomEvent).detail),
		);

		const result = await service.analyze({ now: NOW });

		expect(result.ok).toBe(false);
		expect(received).toEqual([]);
		expect(service.getLastAnalysisReport()).toBeNull();
	});
});
