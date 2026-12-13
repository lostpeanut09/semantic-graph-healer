import { describe, expect, it, vi } from 'vitest';
import { NativeCanvasSource } from '../../src/adapters/nativeCanvasSource';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import { InlineGraphRunner } from '../../src/core/index/inlineGraphRunner';
import { initialIndexState } from '../../src/core/index/indexState';
import type { DetectionReport } from '../../src/core/detection/types';
import { DETECTION_REPORT_EVENT, DetectionService } from '../../src/services/detectionService';
import { createConfiguredApp } from '../conftest';
import { MOCK_VAULT_FILES } from '../fixtures/mockVault';

/**
 * detectionPipeline.test.ts - the phase's end-to-end proof: a mock vault with
 * known defects flows through the real metadata adapter, the inline runner and
 * the detection service into one published report with canvas findings merged.
 */

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const DAY_MS = 86_400_000;

/** One canvas with a source node n1 (outgoing, no incoming) and a target n2. */
const CANVAS = JSON.stringify({
	nodes: [
		{ id: 'n1', type: 'text', text: 'source' },
		{ id: 'n2', type: 'text', text: 'target' },
	],
	edges: [{ id: 'e1', fromNode: 'n1', toNode: 'n2' }],
});

/** The whole pipeline over a mock vault: real adapters, inline runner, stub index state. */
function createPipeline(changed: string[] = []) {
	const app = createConfiguredApp({ ...MOCK_VAULT_FILES, 'boards/b.canvas': CANVAS });
	const source = new NativeMetadataSource(app);
	const runner = new InlineGraphRunner();
	const markdown = () => app.vault.getMarkdownFiles().map((file) => file.path);
	const exclusiveCalls: string[] = [];
	const service = new DetectionService({
		runner,
		source,
		canvas: new NativeCanvasSource(app),
		index: {
			whenIdle: async () => undefined,
			getIndexState: () => ({
				...initialIndexState(),
				analyzedAt: NOW - 45 * DAY_MS,
			}),
			// The real service drains invalidated paths; the test feeds them directly.
			drainChangedPaths: () => changed.splice(0),
			runExclusive: <T>(work: () => Promise<T>): Promise<T> => {
				exclusiveCalls.push('detect');
				return work();
			},
		},
		files: markdown,
		now: () => NOW,
	});
	return { app, source, runner, service, markdown, exclusiveCalls };
}

/** Feeds every markdown note's typed edges into the runner, exactly as the index pass would. */
async function indexVault(source: NativeMetadataSource, runner: InlineGraphRunner, paths: string[]) {
	const upserts = paths.map((path) => {
		const edges = source.edgesForPath(path);
		if (!edges.ok) throw new Error(`fixture path ${path} failed to index`);
		return { path, edges: edges.value };
	});
	await runner.applyDelta({ upserts, deletes: [] });
}

describe('DetectionService end-to-end', () => {
	it('produces a published report for a mock vault with known defects', async () => {
		const { source, runner, service, markdown } = createPipeline();
		await indexVault(source, runner, markdown());
		const events: DetectionReport[] = [];
		service.addEventListener(DETECTION_REPORT_EVENT, (event) => {
			events.push((event as CustomEvent<DetectionReport>).detail);
		});

		const result = await service.run();

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const report = result.value;
		const notesOf = (kind: string) =>
			report.findings.filter((finding) => finding.kind === kind).flatMap((finding) => finding.notes);
		expect(notesOf('orphan')).toContain('notes/empty.md');
		expect(notesOf('broken-link')).toEqual(['notes/alpha.md']);
		expect(notesOf('canvas-black-hole')).toEqual(['boards/b.canvas']);
		expect(report.canvas.canvases).toBe(1);
		expect(report.canvas.parsed).toBe(1);
		expect(report.canvas.skipped).toEqual([]);
		// 45-day-old analysis against the 90-day horizon: the index stamps are real.
		expect(report.health.freshness).toBe(0.5);
		expect(service.getLastReport()).toEqual(report);
		expect(events).toEqual([report]);
	});

	it('backfills facts once per service lifetime', async () => {
		const { source, service } = createPipeline();
		const factsSpy = vi.spyOn(source, 'factsForPath');

		await service.run();
		const afterFirstRun = factsSpy.mock.calls.length;
		expect(afterFirstRun).toBeGreaterThan(0);

		await service.run();

		expect(factsSpy.mock.calls.length).toBe(afterFirstRun);
	});

	it('re-reads facts only for a path the index invalidated (WR-01)', async () => {
		const changed: string[] = [];
		const { source, service } = createPipeline(changed);
		const factsSpy = vi.spyOn(source, 'factsForPath');
		await service.run();
		factsSpy.mockClear();

		changed.push('notes/alpha.md');
		await service.run();

		expect(factsSpy.mock.calls.map(([path]) => path)).toEqual(['notes/alpha.md']);
	});

	it('runs the detect pass exclusively so no index pass can interleave (WR-05)', async () => {
		const { source, runner, service, markdown, exclusiveCalls } = createPipeline();
		await indexVault(source, runner, markdown());

		const result = await service.run();

		expect(result.ok).toBe(true);
		expect(exclusiveCalls).toEqual(['detect']);
	});

	it('returns a typed error when the canvas read rejects (WR-08)', async () => {
		const app = createConfiguredApp(MOCK_VAULT_FILES);
		const source = new NativeMetadataSource(app);
		const runner = new InlineGraphRunner();
		await indexVault(
			source,
			runner,
			app.vault.getMarkdownFiles().map((file) => file.path),
		);
		const service = new DetectionService({
			runner,
			source,
			canvas: { readAll: () => Promise.reject(new Error('disk gone')) },
			index: { whenIdle: async () => undefined, getIndexState: () => initialIndexState() },
			files: () => [],
			now: () => NOW,
		});

		// run() never throws: the rejection leaves as the typed error envelope.
		const result = await service.run();

		expect(result).toEqual({ ok: false, error: { kind: 'vault', message: 'disk gone' } });
	});
});
