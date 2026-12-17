import { describe, expect, it, vi } from 'vitest';
import { NativeCanvasSource } from '../../src/adapters/nativeCanvasSource';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import { createAutomationApi } from '../../src/automation/api';
import { initialIndexState } from '../../src/core/index/indexState';
import { InlineGraphRunner } from '../../src/core/index/inlineGraphRunner';
import { DetectionService } from '../../src/services/detectionService';
import { createConfiguredApp } from '../conftest';
import { MOCK_VAULT_FILES } from '../fixtures/mockVault';

/** Builds a real DetectionService over the mock vault, mirroring the absence harness. */
async function realDetectionService(): Promise<DetectionService> {
	const app = createConfiguredApp(MOCK_VAULT_FILES);
	const source = new NativeMetadataSource(app);
	const runner = new InlineGraphRunner();
	const markdown = app.vault.getMarkdownFiles().map((file) => file.path);
	const upserts: Array<{ path: string; edges: ReturnType<typeof source.edgesForPath> extends
		{ ok: true; value: infer E } ? E : never }> = [];
	for (const path of markdown) {
		const edges = source.edgesForPath(path);
		if (!edges.ok) throw new Error(`fixture edgesForPath failed: ${edges.error.kind}`);
		upserts.push({ path, edges: edges.value });
	}
	const applied = await runner.applyDelta({ upserts, deletes: [] });
	if (!applied.ok) throw new Error(`fixture applyDelta failed: ${applied.error.kind}`);
	const now = Date.UTC(2026, 11, 17, 12, 0, 0);
	return new DetectionService({
		runner,
		source,
		canvas: new NativeCanvasSource(app),
		index: {
			whenIdle: () => Promise.resolve(),
			getIndexState: () => ({ ...initialIndexState(), analyzedAt: now - 86_400_000 }),
		},
		files: () => markdown,
		now: () => now,
	});
}

describe('HealerAutomationApi facade', () => {
	it('exposes exactly the five methods and delegates runAnalysis to run then analyze', async () => {
		const detection = await realDetectionService();
		const run = vi.spyOn(detection, 'run');
		const analyze = vi.spyOn(detection, 'analyze');
		const api = createAutomationApi({
			getDetection: () => detection,
			getRepair: () => null,
		});

		expect(Object.keys(api).sort()).toEqual([
			'executeBatch',
			'getMetrics',
			'getSuggestions',
			'runAnalysis',
			'undoBatch',
		]);
		for (const key of Object.keys(api)) {
			expect(typeof api[key as keyof typeof api]).toBe('function');
		}
		expect('prepareBatch' in api).toBe(false);
		expect('detectionService' in api).toBe(false);
		expect('repairService' in api).toBe(false);
		expect('settings' in api).toBe(false);

		const result = await api.runAnalysis();

		expect(run).toHaveBeenCalledTimes(1);
		expect(analyze).toHaveBeenCalledTimes(1);
		expect(run.mock.invocationCallOrder[0]).toBeLessThan(analyze.mock.invocationCallOrder[0] ?? 0);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.value.summary.notes).toBeGreaterThan(0);
	});
});
