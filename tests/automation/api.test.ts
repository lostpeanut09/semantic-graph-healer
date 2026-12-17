import { Notice } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import { NativeCanvasSource } from '../../src/adapters/nativeCanvasSource';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import {
	createAutomationApi,
	projectBatchReport,
	projectBatchResult,
	type AutomationBatchResult,
	type HealerAutomationApi,
} from '../../src/automation/api';
import { initialIndexState } from '../../src/core/index/indexState';
import { InlineGraphRunner } from '../../src/core/index/inlineGraphRunner';
import type { BatchItemResult } from '../../src/core/repair/batch';
import type { BatchReport, RepairError } from '../../src/core/repair/repairPlan';
import type { TypedEdge } from '../../src/model/graph';
import type { Result } from '../../src/model/errors';
import { DetectionService } from '../../src/services/detectionService';
import { createConfiguredApp } from '../conftest';
import { MOCK_VAULT_FILES } from '../fixtures/mockVault';
import {
	createFakeDetection,
	createFakeRepair,
	createPreparedBatchStub,
	type FakeDetection,
	type FakeRepair,
} from './fakes';
import { makeAnalysisReport, makeDetectionReport, makeFinding } from './fixtures';

type NoticeHook = { constructor__(message: DocumentFragment | string, duration?: number): void };

/** Builds a real DetectionService over the mock vault, mirroring the absence harness. */
async function realDetectionService(): Promise<DetectionService> {
	const app = createConfiguredApp(MOCK_VAULT_FILES);
	const source = new NativeMetadataSource(app);
	const runner = new InlineGraphRunner();
	const markdown = app.vault.getMarkdownFiles().map((file) => file.path);
	const upserts: Array<{ path: string; edges: TypedEdge[] }> = [];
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

const apiWith = (
	detection: FakeDetection | null,
	repair: FakeRepair | null = null,
): HealerAutomationApi =>
	createAutomationApi({
		getDetection: () => detection,
		getRepair: () => repair,
	});

const suggestion = (note: string): BatchItemResult['suggestion'] => ({
	kind: 'reconnect-orphan',
	payload: { note },
});

const appliedItem = (note: string): BatchItemResult => ({
	suggestion: suggestion(note),
	state: 'applied',
	files: [note],
});

const reportWithPlan = (batchId: string, planId: string): BatchReport => ({
	batchId,
	planId,
	state: 'applied',
	files: [{ path: 'notes/A.md', outcome: 'written' }],
});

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
		expect(run.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
			analyze.mock.invocationCallOrder[0] ?? 0,
		);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.value.summary.notes).toBeGreaterThan(0);
	});

	describe('runAnalysis', () => {
		it('returns a typed error and skips analyze when detection fails', async () => {
			const detection = createFakeDetection({
				report: makeDetectionReport(),
				analysis: makeAnalysisReport(),
			});
			detection.runResult = { ok: false, error: { kind: 'vault', message: 'index exploded' } };
			const api = apiWith(detection);

			const result = await api.runAnalysis();

			expect(result).toEqual({ ok: false, error: { kind: 'vault', message: 'index exploded' } });
			expect(detection.calls).toEqual(['run']);
		});

		it('coalesces overlapping calls to one run/analyze pair and clones each result', async () => {
			const analysis = makeAnalysisReport();
			const detection = createFakeDetection({
				report: makeDetectionReport(),
				analysis,
			});
			const api = apiWith(detection);

			const [first, second] = await Promise.all([api.runAnalysis(), api.runAnalysis()]);

			expect(detection.calls.filter((call) => call === 'run')).toHaveLength(1);
			expect(detection.calls.filter((call) => call === 'analyze')).toHaveLength(1);
			expect(first).toEqual({ ok: true, value: analysis });
			expect(second).toEqual({ ok: true, value: analysis });
			expect(first.ok && second.ok && first.value === second.value).toBe(false);
		});

		it('returns a fresh report so mutating it never changes later getMetrics output', async () => {
			const analysis = makeAnalysisReport();
			const detection = createFakeDetection({
				report: makeDetectionReport(),
				analysis,
			});
			const api = apiWith(detection);

			const result = await api.runAnalysis();
			expect(result.ok).toBe(true);
			if (result.ok) {
				(result.value.summary as { notes: number }).notes = 9999;
				(result.value.authorities as unknown[]).push({ path: 'tampered.md', score: 1, rank: 2 });
			}
			const metrics = api.getMetrics();
			expect(metrics.ok).toBe(true);
			if (metrics.ok) {
				expect(metrics.value.analysis?.summary.notes).toBe(analysis.summary.notes);
				expect(metrics.value.analysis?.authorities).toHaveLength(analysis.authorities.length);
			}
		});
	});

	describe('getSuggestions', () => {
		const findingA = makeFinding({
			id: 'f-1',
			kind: 'orphan',
			confidence: 0.9,
			notes: ['notes/A.md', 'notes/B.md'],
			explanation: 'no incoming links',
			suggestion: { kind: 'reconnect-orphan', payload: { note: 'notes/A.md', nested: { x: 1 } } },
		});
		const findingB = makeFinding({
			id: 'f-2',
			kind: 'missing-reciprocal',
			confidence: 0.6,
			notes: ['notes/C.md'],
			explanation: 'missing reciprocal',
			suggestion: { kind: 'add-reciprocal', payload: { note: 'notes/C.md' } },
		});
		const findingC = makeFinding({
			id: 'f-3',
			kind: 'orphan',
			confidence: 0.75,
			notes: ['notes/A.md', 'notes/D.md'],
			explanation: 'second orphan',
			suggestion: { kind: 'reconnect-orphan', payload: { note: 'notes/A.md' } },
		});

		it('returns ok([]) before any report exists and ok([]) with no detection service', () => {
			const empty = apiWith(createFakeDetection());
			expect(empty.getSuggestions()).toEqual({ ok: true, value: [] });
			expect(apiWith(null).getSuggestions()).toEqual({ ok: true, value: [] });
		});

		it('projects plain SuggestionView copies mapping detector to Finding.kind and kind to Suggestion.kind', () => {
			const detection = createFakeDetection({
				report: makeDetectionReport({ findings: [findingA, findingB, findingC] }),
			});
			const api = apiWith(detection);

			const result = api.getSuggestions();

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value).toHaveLength(3);
			expect(result.value[0]).toEqual({
				findingId: 'f-1',
				detector: 'orphan',
				kind: 'reconnect-orphan',
				confidence: 0.9,
				notes: ['notes/A.md', 'notes/B.md'],
				explanation: 'no incoming links',
				suggestion: {
					kind: 'reconnect-orphan',
					payload: { note: 'notes/A.md', nested: { x: 1 } },
				},
			});
			expect(result.value[1]?.detector).toBe('missing-reciprocal');
			expect(result.value[1]?.kind).toBe('add-reciprocal');
		});

		it('isolates returned array, notes and payload from the service report', () => {
			const detection = createFakeDetection({
				report: makeDetectionReport({ findings: [findingA, findingB] }),
			});
			const api = apiWith(detection);
			const first = api.getSuggestions();
			expect(first.ok).toBe(true);
			if (!first.ok) return;
			const view = first.value[0];
			expect(view).toBeDefined();
			if (view === undefined) return;
			(view.notes as string[]).push('tampered.md');
			(view.suggestion.payload as { note: string }).note = 'tampered.md';
			((view.suggestion.payload as { nested: { x: number } }).nested).x = 99;
			(first.value as unknown[]).push('extra');

			const second = api.getSuggestions();
			expect(second.ok).toBe(true);
			if (!second.ok) return;
			expect(second.value).toHaveLength(2);
			expect(second.value[0]?.notes).toEqual(['notes/A.md', 'notes/B.md']);
			expect(second.value[0]?.suggestion.payload).toEqual({
				note: 'notes/A.md',
				nested: { x: 1 },
			});
			expect(detection.report?.findings[0]?.notes).toEqual(['notes/A.md', 'notes/B.md']);
		});

		it('narrows by kind, detector, inclusive minConfidence and note membership', () => {
			const detection = createFakeDetection({
				report: makeDetectionReport({ findings: [findingA, findingB, findingC] }),
			});
			const api = apiWith(detection);
			const idsOf = (filter: Parameters<HealerAutomationApi['getSuggestions']>[0]): string[] => {
				const result = api.getSuggestions(filter);
				expect(result.ok).toBe(true);
				return result.ok ? result.value.map((view) => view.findingId) : [];
			};

			expect(idsOf({ kind: 'add-reciprocal' })).toEqual(['f-2']);
			expect(idsOf({ detector: 'orphan' })).toEqual(['f-1', 'f-3']);
			expect(idsOf({ minConfidence: 0.75 })).toEqual(['f-1', 'f-3']);
			expect(idsOf({ note: 'notes/A.md' })).toEqual(['f-1', 'f-3']);
			expect(idsOf({ detector: 'orphan', minConfidence: 0.8 })).toEqual(['f-1']);
		});

		it('rejects unknown filter keys and wrong types with a parse error and zero report access', () => {
			const detection = createFakeDetection({
				report: makeDetectionReport({ findings: [findingA] }),
			});
			const api = apiWith(detection);

			for (const filter of [
				{ bogus: true },
				{ minConfidence: '0.5' },
				{ minConfidence: Number.NaN },
				{ minConfidence: 2 },
				{ kind: 5 },
				null,
			]) {
				const result = api.getSuggestions(filter as never);
				expect(result.ok).toBe(false);
				if (result.ok) continue;
				expect(result.error.kind).toBe('parse');
				if (result.error.kind === 'parse') {
					expect(result.error.path).toBe('automation:suggestions');
					expect(result.error.issues.length).toBeGreaterThan(0);
				}
			}
			expect(detection.calls).toEqual([]);
		});
	});

	describe('getMetrics', () => {
		it('returns a typed not_run error before any report exists', () => {
			expect(apiWith(null).getMetrics()).toEqual({ ok: false, error: { kind: 'not_run' } });
			const detection = createFakeDetection();
			expect(apiWith(detection).getMetrics()).toEqual({
				ok: false,
				error: { kind: 'not_run' },
			});
		});

		it('returns the detection slice with analysis null after detection only, and survives JSON round-trips', () => {
			const report = makeDetectionReport();
			const detection = createFakeDetection({ report });
			const api = apiWith(detection);

			const result = api.getMetrics();

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.detection).toEqual({
				generatedAt: report.generatedAt,
				health: report.health,
				graph: report.graph,
				summary: report.summary,
				metrics: report.metrics,
			});
			expect(result.value.analysis).toBeNull();
			expect(JSON.parse(JSON.stringify(result))).toEqual(result);
		});

		it('includes the cloned analysis snapshot after runAnalysis and isolates mutations', async () => {
			const analysis = makeAnalysisReport();
			const report = makeDetectionReport();
			const detection = createFakeDetection({ report, analysis });
			const api = apiWith(detection);
			await api.runAnalysis();

			const first = api.getMetrics();
			expect(first.ok).toBe(true);
			if (!first.ok) return;
			expect(first.value.analysis).toEqual(analysis);
			if (first.value.analysis !== null) {
				(first.value.analysis.summary as { notes: number }).notes = 0;
				(first.value.analysis.authorities as unknown[]).length = 0;
			}
			if (first.value.detection !== null) {
				(first.value.detection.health as { connectivity: number }).connectivity = 0;
			}
			const second = api.getMetrics();
			expect(second.ok).toBe(true);
			if (!second.ok) return;
			expect(second.value.analysis?.summary.notes).toBe(analysis.summary.notes);
			expect(second.value.analysis?.authorities).toHaveLength(analysis.authorities.length);
			expect(second.value.detection?.health.connectivity).toBe(report.health.connectivity);
		});
	});

	describe('executeBatch', () => {
		const finding = makeFinding({
			id: 'f-1',
			kind: 'orphan',
			confidence: 0.9,
			notes: ['notes/A.md'],
			suggestion: { kind: 'reconnect-orphan', payload: { note: 'notes/A.md' } },
		});
		const detection = (): FakeDetection =>
			createFakeDetection({ report: makeDetectionReport({ findings: [finding] }) });

		it('returns a typed not_found error with zero service calls for an unknown finding id', async () => {
			const repair = createFakeRepair({ prepared: createPreparedBatchStub() });
			const api = apiWith(detection(), repair);

			const result = await api.executeBatch([{ findingId: 'nope' }]);

			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error.kind).toBe('not_found');
				if (result.error.kind === 'not_found') expect(result.error.path).toBe('nope');
			}
			expect(repair.calls).toEqual([]);
		});

		it('prepares once with { suggestion, finding } and executes once with the supplied token, stripping planId', async () => {
			const batchId = 'batch-1';
			const planId = 'plan-secret';
			const token = { confirmedByUser: true as const, planId };
			const repaired = createFakeRepair({
				prepared: createPreparedBatchStub({
					planId,
					batchId,
					requiresConfirmation: false,
					items: [appliedItem('notes/A.md')],
				}),
				executeResult: {
					ok: true,
					value: {
						batchId,
						planId,
						items: [appliedItem('notes/A.md')],
						report: reportWithPlan(batchId, planId),
					},
				},
			});
			const api = apiWith(detection(), repaired);

			const result = await api.executeBatch([{ findingId: 'f-1' }], token);

			expect(repaired.calls).toEqual(['prepareBatch', 'executeBatch']);
			expect(repaired.preparedInputs).toHaveLength(1);
			expect(repaired.preparedInputs[0]?.[0]).toEqual({
				suggestion: finding.suggestion,
				finding,
			});
			expect(repaired.executed).toHaveLength(1);
			expect(repaired.executed[0]?.token).toEqual(token);
			expect(result.ok).toBe(true);
			if (result.ok) {
				expect(result.value.batchId).toBe(batchId);
				expect(result.value.items[0]?.state).toBe('applied');
				expect(result.value.report.state).toBe('applied');
			}
			expect(JSON.stringify(result)).not.toContain(planId);
			expect(JSON.stringify(result)).not.toContain('planId');
		});

		it('returns confirmation_required with an empty planId and zero executeBatch calls for a destructive batch without a token', async () => {
			const planId = 'plan-secret';
			const repair = createFakeRepair({
				prepared: createPreparedBatchStub({
					planId,
					requiresConfirmation: true,
					items: [appliedItem('notes/A.md')],
				}),
			});
			const api = apiWith(detection(), repair);

			const result = await api.executeBatch([{ findingId: 'f-1' }]);

			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error.kind).toBe('confirmation_required');
				if (result.error.kind === 'confirmation_required') expect(result.error.planId).toBe('');
			}
			expect(repair.calls).toEqual(['prepareBatch']);
			expect(JSON.stringify(result)).not.toContain(planId);
		});

		it('normalizes a service confirmation_required error so the prepared plan id never appears', async () => {
			const planId = 'plan-secret';
			const repair = createFakeRepair({
				prepared: createPreparedBatchStub({ planId, requiresConfirmation: true }),
				executeResult: {
					ok: false,
					error: { kind: 'confirmation_required', planId, message: 'confirmation required' },
				},
			});
			const api = apiWith(detection(), repair);

			const result = await api.executeBatch([{ findingId: 'f-1' }], {
				confirmedByUser: true,
				planId,
			});

			expect(result.ok).toBe(false);
			if (!result.ok && result.error.kind === 'confirmation_required') {
				expect(result.error.planId).toBe('');
			}
			expect(JSON.stringify(result)).not.toContain(planId);
		});

		it('strips planId from nested error reports and leaves non-destructive batches token-free', async () => {
			const planId = 'plan-secret';
			const repair = createFakeRepair({
				prepared: createPreparedBatchStub({ planId, requiresConfirmation: false }),
				executeResult: {
					ok: false,
					error: {
						kind: 'partial',
						batchId: 'batch-1',
						message: 'partial write',
						report: {
							batchId: 'batch-1',
							planId,
							state: 'partial',
							files: [{ path: 'notes/A.md', outcome: 'written' }],
						},
					},
				},
			});
			const api = apiWith(detection(), repair);

			const result = await api.executeBatch([{ findingId: 'f-1' }]);

			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error.kind).toBe('partial');
				if (result.error.kind === 'partial') {
					expect('planId' in result.error.report).toBe(false);
				}
			}
			expect(repair.executed[0]?.token).toBeUndefined();
			expect(JSON.stringify(result)).not.toContain(planId);
		});

		it('rejects malformed batch items typed with zero prepareBatch/executeBatch calls', async () => {
			const repair = createFakeRepair({ prepared: createPreparedBatchStub() });
			const api = apiWith(detection(), repair);

			for (const items of [
				'not-an-array',
				[{ findingId: 42 }],
				[{ findingId: 'f-1', extra: true }],
				Array.from({ length: 201 }, () => ({ findingId: 'f-1' })),
				[],
			]) {
				const result = await api.executeBatch(items as never);
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error.kind).toBe('vault');
			}
			expect(repair.calls).toEqual([]);
		});
	});

	describe('undoBatch', () => {
		it('trims, validates and delegates once, projecting the report without planId', async () => {
			const planId = 'plan-secret';
			const repair = createFakeRepair({
				undoResult: {
					ok: true,
					value: {
						batchId: 'batch-1',
						planId,
						state: 'undone',
						files: [{ path: 'notes/A.md', outcome: 'restored' }],
					},
				},
			});
			const api = apiWith(createFakeDetection(), repair);

			const result = await api.undoBatch('  batch-1  ');

			expect(repair.calls).toEqual(['undoBatch']);
			expect(repair.undone).toEqual(['batch-1']);
			expect(result.ok).toBe(true);
			if (result.ok) {
				expect(result.value).toEqual({
					batchId: 'batch-1',
					state: 'undone',
					files: [{ path: 'notes/A.md', outcome: 'restored' }],
				});
			}
			expect(JSON.stringify(result)).not.toContain(planId);
			expect(JSON.stringify(result)).not.toContain('planId');
		});

		it('rejects empty, overlong and unsafe batch ids with zero service calls', async () => {
			const repair = createFakeRepair();
			const api = apiWith(createFakeDetection(), repair);

			for (const batchId of ['', '   ', 'x'.repeat(129), '../evil', 'batch 1']) {
				const result = await api.undoBatch(batchId);
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error.kind).toBe('vault');
			}
			expect(repair.calls).toEqual([]);
		});

		it('returns a typed vault error when no repair service is available', async () => {
			const result = await apiWith(createFakeDetection(), null).undoBatch('batch-1');
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error.kind).toBe('vault');
				if (result.error.kind === 'vault') expect(result.error.message).toContain('unavailable');
			}
		});
	});

	describe('silence and surface isolation', () => {
		it('never throws and never constructs a Notice even when services throw or are null', async () => {
			const notice = vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');
			const throwingDetection = {
				run: () => Promise.reject(new Error('run boom')),
				analyze: () => Promise.reject(new Error('analyze boom')),
				getLastReport: (): never => {
					throw new Error('report boom');
				},
			};
			const throwingRepair = {
				prepareBatch: () => Promise.reject(new Error('prepare boom')),
				executeBatch: () => Promise.reject(new Error('execute boom')),
				undoBatch: () => Promise.reject(new Error('undo boom')),
			};
			const api = createAutomationApi({
				getDetection: () => throwingDetection,
				getRepair: () => throwingRepair,
			});
			const nullApi = createAutomationApi({ getDetection: () => null, getRepair: () => null });

			expect((await api.runAnalysis()).ok).toBe(false);
			expect(api.getSuggestions().ok).toBe(false);
			expect(api.getMetrics().ok).toBe(false);
			expect((await api.executeBatch([{ findingId: 'f-1' }])).ok).toBe(false);
			expect((await api.undoBatch('batch-1')).ok).toBe(false);
			expect((await nullApi.runAnalysis()).ok).toBe(false);
			expect(nullApi.getSuggestions()).toEqual({ ok: true, value: [] });
			expect(nullApi.getMetrics().ok).toBe(false);
			expect((await nullApi.executeBatch([{ findingId: 'f-1' }])).ok).toBe(false);
			expect((await nullApi.undoBatch('batch-1')).ok).toBe(false);
			expect(notice).not.toHaveBeenCalled();
		});

		it('freezes the facade to exactly five own properties and no service or plan-id surface', () => {
			const api = apiWith(createFakeDetection(), createFakeRepair());
			expect(Object.isFrozen(api)).toBe(true);
			expect(Object.getOwnPropertyNames(api).sort()).toEqual([
				'executeBatch',
				'getMetrics',
				'getSuggestions',
				'runAnalysis',
				'undoBatch',
			]);
			expect('prepareBatch' in api).toBe(false);
			expect('planId' in api).toBe(false);
			expect(Object.prototype.hasOwnProperty.call(api, 'settings')).toBe(false);
		});

		it('exports projections that strip planId from results and reports', () => {
			const planId = 'plan-secret';
			const report: BatchReport = reportWithPlan('batch-1', planId);
			const result = {
				batchId: 'batch-1',
				planId,
				items: [appliedItem('notes/A.md')],
				report,
			};
			expect(projectBatchReport(report)).toEqual({
				batchId: 'batch-1',
				state: 'applied',
				files: [{ path: 'notes/A.md', outcome: 'written' }],
			});
			expect(projectBatchResult(result)).toEqual({
				batchId: 'batch-1',
				items: [appliedItem('notes/A.md')],
				report: {
					batchId: 'batch-1',
					state: 'applied',
					files: [{ path: 'notes/A.md', outcome: 'written' }],
				},
			});
			expect(JSON.stringify(projectBatchResult(result))).not.toContain(planId);
		});
	});
});

/** Type-level assertion that the facade return shapes stay the pinned envelope types. */
const _shapeCheck: HealerAutomationApi['executeBatch'] extends (
	items: readonly { readonly findingId: string }[],
	token?: { readonly confirmedByUser: true; readonly planId: string },
) => Promise<Result<AutomationBatchResult, RepairError>> ? true : never = true;
void _shapeCheck;
