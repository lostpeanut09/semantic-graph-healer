import { describe, expect, it, vi } from 'vitest';
import type {
	AutomationBatchReport,
	AutomationBatchResult,
	HealerAutomationApi,
	MetricsSnapshot,
	SuggestionView,
} from '../../src/automation/api';
import { projectBatchResult } from '../../src/automation/api';
import { writeAutomationJson, type OutputWriteDeps } from '../../src/automation/outputWrite';
import {
	batchInputsFromViews,
	createSghUriHandler,
	runConfirmedBatch,
	type ConfirmedBatchDeps,
	type UriWriteDeps,
} from '../../src/automation/uri';
import type { Result } from '../../src/model/errors';
import type { BatchItemInput, BatchResult, PreparedBatch } from '../../src/core/repair/batch';
import type { BatchReport, RepairError, RepairPlan } from '../../src/core/repair/repairPlan';
import type { ConfirmationToken, RepairSummary } from '../../src/ui/repairConfirmationModal';
import {
	createFakeNotifier,
	createFakeOutputAdapter,
	createPreparedBatchStub,
	type FakeOutputAdapter,
} from './fakes';
import { makeAnalysisReport } from './fixtures';

const sampleView: SuggestionView = {
	findingId: 'f-1',
	detector: 'orphan',
	kind: 'reconnect-orphan',
	confidence: 0.9,
	notes: ['notes/A.md'],
	explanation: 'no incoming links',
	suggestion: { kind: 'reconnect-orphan', payload: { note: 'notes/A.md' } },
};

const sampleMetrics: MetricsSnapshot = {
	detection: {
		generatedAt: 1700000000000,
		health: {
			connectivity: 0.85,
			linkIntegrity: 0.9,
			structure: 0.75,
			freshness: 0.6,
			densityBand: 'dense',
		},
		graph: { nodes: 42, edges: 137, unresolved: 3 },
		summary: {
			notes: 42,
			edges: 137,
			unresolved: 3,
			maxInDegree: 5,
			maxOutDegree: 4,
			communityCount: 2,
			density: 0.079,
			densityBand: 'dense',
		},
		metrics: [],
	},
	analysis: makeAnalysisReport(),
};

/** Spy facade matching the five-method contract; defaults to a typed not_run metrics state. */
function spyAutomation(overrides: Partial<HealerAutomationApi> = {}): HealerAutomationApi {
	const unusedBatch: Result<AutomationBatchResult, RepairError> = {
		ok: false,
		error: { kind: 'vault', message: 'unused' },
	};
	const base: HealerAutomationApi = {
		runAnalysis: vi.fn(async () => ({ ok: true as const, value: makeAnalysisReport() })),
		getSuggestions: vi.fn(() => ({ ok: true as const, value: [sampleView] })),
		getMetrics: vi.fn(() => ({ ok: false as const, error: { kind: 'not_run' as const } })),
		executeBatch: vi.fn(async () => unusedBatch),
		undoBatch: vi.fn(async () => unusedBatch),
	};
	return { ...base, ...overrides };
}

const depsFor = (adapter: FakeOutputAdapter): OutputWriteDeps => ({
	exists: (path) => adapter.exists(path),
	mkdir: (path) => adapter.mkdir(path),
	write: (path, data) => adapter.write(path, data),
});

const noCalls = (automation: HealerAutomationApi): void => {
	expect(automation.runAnalysis).not.toHaveBeenCalled();
	expect(automation.getSuggestions).not.toHaveBeenCalled();
	expect(automation.getMetrics).not.toHaveBeenCalled();
	expect(automation.executeBatch).not.toHaveBeenCalled();
	expect(automation.undoBatch).not.toHaveBeenCalled();
};

describe('sgh URI handler', () => {
	it('rejects an unknown or missing op with a typed parse notice and zero facade calls', async () => {
		const automation = spyAutomation();
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
		});

		await handler({ action: 'sgh', op: 'bogus' });
		await handler({ action: 'sgh' });

		expect(notifier.messages).toEqual([
			'Semantic Graph Healer: automation failed (parse)',
			'Semantic Graph Healer: automation failed (parse)',
		]);
		noCalls(automation);
	});

	it('accepts action sgh with optional vault and rejects a token param with zero calls', async () => {
		const automation = spyAutomation();
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
		});

		await handler({ action: 'sgh', op: 'metrics', vault: 'MyVault' });

		expect(automation.getMetrics).toHaveBeenCalledTimes(1);
		expect(notifier.messages).toEqual(['Semantic Graph Healer: automation failed (not_run)']);

		await handler({ action: 'sgh', op: 'metrics', token: 'forged' });

		expect(automation.getMetrics).toHaveBeenCalledTimes(1);
		expect(notifier.messages[1]).toBe('Semantic Graph Healer: automation failed (parse)');
	});

	describe('read ops', () => {
		it('maps op=analyze onto runAnalysis and notifies a sentence-case note/edge summary', async () => {
			const automation = spyAutomation();
			const notifier = createFakeNotifier();
			const handler = createSghUriHandler({
				automation,
				notify: (message) => notifier.notify(message),
			});

			await handler({ action: 'sgh', op: 'analyze' });

			expect(automation.runAnalysis).toHaveBeenCalledTimes(1);
			expect(notifier.messages).toHaveLength(1);
			expect(notifier.messages[0]).toMatch(/Analysis: 42 notes, 137 edges/);
		});

		it('notifies a typed failure line for analyze errors and includes vault detail only', async () => {
			const vaultFail = spyAutomation({
				runAnalysis: vi.fn(async () => ({
					ok: false as const,
					error: { kind: 'vault' as const, message: 'analysis exploded' },
				})),
			});
			const vaultNotifier = createFakeNotifier();
			const vaultHandler = createSghUriHandler({
				automation: vaultFail,
				notify: (message) => vaultNotifier.notify(message),
			});
			await vaultHandler({ action: 'sgh', op: 'analyze' });
			expect(vaultNotifier.messages).toEqual([
				'Semantic Graph Healer: automation failed (vault): analysis exploded',
			]);

			const parseFail = spyAutomation({
				runAnalysis: vi.fn(async () => ({
					ok: false as const,
					error: { kind: 'parse' as const, path: 'p', issues: ['bad'] },
				})),
			});
			const parseNotifier = createFakeNotifier();
			const parseHandler = createSghUriHandler({
				automation: parseFail,
				notify: (message) => parseNotifier.notify(message),
			});
			await parseHandler({ action: 'sgh', op: 'analyze' });
			expect(parseNotifier.messages).toEqual([
				'Semantic Graph Healer: automation failed (parse)',
			]);
		});

		it('parses suggestion filter params and passes the typed filter to getSuggestions', async () => {
			const automation = spyAutomation();
			const notifier = createFakeNotifier();
			const handler = createSghUriHandler({
				automation,
				notify: (message) => notifier.notify(message),
			});

			await handler({
				action: 'sgh',
				op: 'suggestions',
				kind: 'add-reciprocal',
				detector: 'missing-reciprocal',
				minConfidence: '0.75',
				note: 'notes/A.md',
			});

			expect(automation.getSuggestions).toHaveBeenCalledWith({
				kind: 'add-reciprocal',
				detector: 'missing-reciprocal',
				minConfidence: 0.75,
				note: 'notes/A.md',
			});
			expect(notifier.messages[0]).toMatch(/Suggestions: 1 suggestion/);
		});

		it('passes an empty filter object when suggestions op carries no filter params', async () => {
			const automation = spyAutomation();
			const notifier = createFakeNotifier();
			const handler = createSghUriHandler({
				automation,
				notify: (message) => notifier.notify(message),
			});

			await handler({ action: 'sgh', op: 'suggestions' });

			expect(automation.getSuggestions).toHaveBeenCalledWith({});
		});

		it('rejects invalid numeric minConfidence values with a typed parse Notice and zero calls', async () => {
			for (const value of ['abc', '1.5', '-0.1', '', 'Infinity']) {
				const automation = spyAutomation();
				const notifier = createFakeNotifier();
				const handler = createSghUriHandler({
					automation,
					notify: (message) => notifier.notify(message),
				});
				await handler({ action: 'sgh', op: 'suggestions', minConfidence: value });
				expect(notifier.messages).toEqual([
					'Semantic Graph Healer: automation failed (parse)',
				]);
				expect(automation.getSuggestions).not.toHaveBeenCalled();
			}
		});

		it('maps op=metrics onto getMetrics and notices the detection/analysis summary', async () => {
			const automation = spyAutomation({
				getMetrics: vi.fn(() => ({ ok: true as const, value: sampleMetrics })),
			});
			const notifier = createFakeNotifier();
			const handler = createSghUriHandler({
				automation,
				notify: (message) => notifier.notify(message),
			});

			await handler({ action: 'sgh', op: 'metrics' });

			expect(automation.getMetrics).toHaveBeenCalledTimes(1);
			expect(notifier.messages).toHaveLength(1);
			expect(notifier.messages[0]).toContain('detection 42 notes, 137 edges');
			expect(notifier.messages[0]).toContain('analysis 42 notes, 137 edges');
		});

		it('rejects missing/wrong action, unknown ops, extra keys and write-confirmation params with zero calls', async () => {
			const cases: Record<string, string>[] = [
				{ op: 'metrics' },
				{ action: 'nope', op: 'metrics' },
				{ action: 'sgh' },
				{ action: 'sgh', op: 'execute' },
				{ action: 'sgh', op: 'undo' },
				{ action: 'sgh', op: 'bogus' },
				{ action: 'sgh', op: 'metrics', extra: 'x' },
				{ action: 'sgh', op: 'metrics', token: 'forged' },
				{ action: 'sgh', op: 'metrics', planId: 'plan-1' },
				{ action: 'sgh', op: 'metrics', confirm: 'true' },
				{ action: 'sgh', op: 'analyze', extra: 'x' },
				{ action: 'sgh', op: 'suggestions', extra: 'x' },
			];
			for (const params of cases) {
				const automation = spyAutomation();
				const notifier = createFakeNotifier();
				const handler = createSghUriHandler({
					automation,
					notify: (message) => notifier.notify(message),
				});
				await handler(params);
				expect(notifier.messages).toEqual([
					'Semantic Graph Healer: automation failed (parse)',
				]);
				noCalls(automation);
			}
		});

		it('never rejects even when a facade method throws or rejects', async () => {
			const throwing = spyAutomation({
				getMetrics: vi.fn(() => {
					throw new Error('metrics boom');
				}),
			});
			const throwingNotifier = createFakeNotifier();
			const throwingHandler = createSghUriHandler({
				automation: throwing,
				notify: (message) => throwingNotifier.notify(message),
			});
			await expect(
				throwingHandler({ action: 'sgh', op: 'metrics' }),
			).resolves.toBeUndefined();
			expect(throwingNotifier.messages.some((m) => m.includes('automation failed'))).toBe(true);

			const rejecting = spyAutomation({
				runAnalysis: vi.fn(() => Promise.reject(new Error('reject boom'))),
			});
			const rejectingNotifier = createFakeNotifier();
			const rejectingHandler = createSghUriHandler({
				automation: rejecting,
				notify: (message) => rejectingNotifier.notify(message),
			});
			await expect(
				rejectingHandler({ action: 'sgh', op: 'analyze' }),
			).resolves.toBeUndefined();
			expect(rejectingNotifier.messages.some((m) => m.includes('automation failed'))).toBe(true);
		});
	});

	describe('hidden-root JSON output', () => {
		it('writes pretty-printed JSON through the injected writer once and notices the saved path', async () => {
			const analysis = makeAnalysisReport();
			const automation = spyAutomation({
				runAnalysis: vi.fn(async () => ({ ok: true as const, value: analysis })),
			});
			const adapter = createFakeOutputAdapter();
			const output = vi.fn((path: string, payload: unknown) =>
				writeAutomationJson(depsFor(adapter), path, payload),
			);
			const notifier = createFakeNotifier();
			const handler = createSghUriHandler({
				automation,
				notify: (message) => notifier.notify(message),
				output,
			});

			await handler({ action: 'sgh', op: 'analyze', output: '.sgh/report.json' });

			expect(output).toHaveBeenCalledTimes(1);
			expect(output).toHaveBeenCalledWith('.sgh/report.json', analysis);
			expect(adapter.files.get('.sgh/report.json')).toBe(JSON.stringify(analysis, null, 2));
			expect(notifier.messages).toEqual([
				'Automation output saved to .sgh/report.json',
			]);
		});

		it('makes zero adapter calls when no output path is supplied', async () => {
			const automation = spyAutomation();
			const adapter = createFakeOutputAdapter();
			const output = vi.fn((path: string, payload: unknown) =>
				writeAutomationJson(depsFor(adapter), path, payload),
			);
			const notifier = createFakeNotifier();
			const handler = createSghUriHandler({
				automation,
				notify: (message) => notifier.notify(message),
				output,
			});

			await handler({ action: 'sgh', op: 'analyze' });

			expect(output).not.toHaveBeenCalled();
			expect(adapter.calls).toEqual([]);
		});

		it('turns writer failures and rejections into typed Notices and never throws', async () => {
			const automation = spyAutomation();
			const failingNotifier = createFakeNotifier();
			const failingHandler = createSghUriHandler({
				automation,
				notify: (message) => failingNotifier.notify(message),
				output: async () => ({
					ok: false,
					error: {
						kind: 'invalid_output_path',
						path: '..raw-secret-path.json',
						reason: 'traversal',
					},
				}),
			});
			await expect(
				failingHandler({ action: 'sgh', op: 'analyze', output: '..raw-secret-path.json' }),
			).resolves.toBeUndefined();
			expect(failingNotifier.messages).toEqual([
				'Semantic Graph Healer: automation failed (invalid_output_path)',
			]);

			const rejectingNotifier = createFakeNotifier();
			const rejectingHandler = createSghUriHandler({
				automation,
				notify: (message) => rejectingNotifier.notify(message),
				output: () => Promise.reject(new Error('disk full')),
			});
			await expect(
				rejectingHandler({ action: 'sgh', op: 'analyze', output: '.sgh/report.json' }),
			).resolves.toBeUndefined();
			expect(rejectingNotifier.messages).toEqual([
				'Semantic Graph Healer: automation failed (write_failed)',
			]);
		});

		it('never echoes raw URI parameter values in parse or failure Notices and writes only validated data', async () => {
			const automation = spyAutomation();
			const notifier = createFakeNotifier();
			const adapter = createFakeOutputAdapter();
			const output = vi.fn((path: string, payload: unknown) =>
				writeAutomationJson(depsFor(adapter), path, payload),
			);
			const handler = createSghUriHandler({
				automation,
				notify: (message) => notifier.notify(message),
				output,
			});

			await handler({
				action: 'sgh',
				op: 'suggestions',
				token: 'raw-secret-token',
			});
			expect(notifier.messages[0]).toBe('Semantic Graph Healer: automation failed (parse)');
			expect(notifier.messages[0]).not.toContain('raw-secret-token');

			await handler({
				action: 'sgh',
				op: 'suggestions',
				vault: 'raw-vault-secret',
				output: '.sgh/suggestions.json',
			});
			const written = adapter.files.get('.sgh/suggestions.json') ?? '';
			expect(written).toBe(JSON.stringify([sampleView], null, 2));
			expect(written).not.toContain('raw-vault-secret');
			expect(notifier.messages[notifier.messages.length - 1]).toBe(
				'Automation output saved to .sgh/suggestions.json',
			);
		});
	});
});

const selectionView = (id: string, overrides: Partial<SuggestionView> = {}): SuggestionView => ({
	findingId: id,
	detector: 'orphan',
	kind: 'reconnect-orphan',
	confidence: 0.8,
	notes: ['notes/A.md'],
	explanation: 'no incoming links',
	suggestion: { kind: 'reconnect-orphan', payload: { note: 'notes/A.md' } },
	...overrides,
});

describe('batchInputsFromViews', () => {
	it('rebuilds finding and suggestion inputs with the pinned inverse mapping and fresh copies', () => {
		const original = selectionView('f-1', {
			notes: ['a.md', 'b.md'],
			suggestion: { kind: 'add-reciprocal', payload: { from: 'a.md', to: 'b.md' } },
		});
		const result = batchInputsFromViews([original], { findingId: 'f-1' });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toHaveLength(1);
		const input = result.value[0];
		expect(input?.finding?.id).toBe('f-1');
		expect(input?.finding?.kind).toBe('orphan');
		expect(input?.finding?.confidence).toBe(0.8);
		expect(input?.finding?.notes).toEqual(['a.md', 'b.md']);
		expect(input?.finding?.explanation).toBe('no incoming links');
		expect(input?.finding?.suggestion).toEqual({
			kind: 'add-reciprocal',
			payload: { from: 'a.md', to: 'b.md' },
		});
		expect(input?.suggestion).toEqual({
			kind: 'add-reciprocal',
			payload: { from: 'a.md', to: 'b.md' },
		});
		expect(input?.finding?.notes).not.toBe(original.notes);
		expect(input?.finding?.suggestion.payload).not.toBe(original.suggestion.payload);
		expect(input?.suggestion.payload).not.toBe(original.suggestion.payload);
	});

	it('filters by exact findingId and returns a typed not_found when nothing matches', () => {
		const views = [selectionView('f-1'), selectionView('f-2'), selectionView('f-3')];
		const filtered = batchInputsFromViews(views, { findingId: 'f-2' });
		expect(filtered.ok).toBe(true);
		if (filtered.ok) {
			expect(filtered.value.map((input) => input.finding?.id)).toEqual(['f-2']);
		}

		const missing = batchInputsFromViews(views, { findingId: 'missing' });
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.error.kind).toBe('not_found');

		const empty = batchInputsFromViews([], {});
		expect(empty.ok).toBe(false);
		if (!empty.ok) expect(empty.error.kind).toBe('not_found');
	});

	it('preserves canonical order, defaults the limit to 50 and caps it at 200', () => {
		const views = Array.from({ length: 205 }, (_, index) => selectionView(`f-${index + 1}`));
		const defaultCapped = batchInputsFromViews(views, {});
		expect(defaultCapped.ok).toBe(true);
		if (defaultCapped.ok) {
			expect(defaultCapped.value).toHaveLength(50);
			expect(defaultCapped.value[0]?.finding?.id).toBe('f-1');
			expect(defaultCapped.value[49]?.finding?.id).toBe('f-50');
		}

		const explicit = batchInputsFromViews(views, { limit: 2 });
		expect(explicit.ok).toBe(true);
		if (explicit.ok) {
			expect(explicit.value.map((input) => input.finding?.id)).toEqual(['f-1', 'f-2']);
		}

		const maxed = batchInputsFromViews(views, { limit: 500 });
		expect(maxed.ok).toBe(true);
		if (maxed.ok) expect(maxed.value).toHaveLength(200);
	});
});

const makeBatchResult = (overrides: Partial<BatchResult> = {}): BatchResult => ({
	batchId: 'batch-1',
	planId: 'plan-secret',
	items: [
		{
			suggestion: { kind: 'add-reciprocal', payload: { from: 'notes/A.md', to: 'notes/B.md' } },
			state: 'applied',
			files: ['notes/A.md'],
		},
	],
	report: {
		batchId: 'batch-1',
		planId: 'plan-secret',
		state: 'applied',
		files: [{ path: 'notes/A.md', outcome: 'written' }],
	},
	...overrides,
});

interface WriteFakes {
	readonly order: string[];
	readonly prepared: PreparedBatch;
	readonly summary: RepairSummary;
	readonly token: ConfirmationToken;
	readonly result: BatchResult;
	readonly write: UriWriteDeps;
	readonly prepareBatch: ReturnType<typeof vi.fn>;
	readonly summarizePlan: ReturnType<typeof vi.fn>;
	readonly openExecuteModal: ReturnType<typeof vi.fn>;
	readonly executeBatch: ReturnType<typeof vi.fn>;
	readonly openUndoModal: ReturnType<typeof vi.fn>;
}

function createWriteFakes(
	options: {
		readonly modalToken?: ConfirmationToken | null;
		readonly undoConfirmed?: boolean;
		readonly prepared?: PreparedBatch;
		readonly execute?: (
			prepared: PreparedBatch,
			token: ConfirmationToken,
		) => Promise<Result<BatchResult, RepairError>>;
	} = {},
): WriteFakes {
	const order: string[] = [];
	const prepared =
		options.prepared ??
		createPreparedBatchStub({ planId: 'plan-secret', batchId: 'batch-1', requiresConfirmation: true });
	const summary: RepairSummary = {
		planId: 'plan-secret',
		title: 'Repair: add-reciprocal',
		files: [],
		countsByKind: { 'add-reciprocal': 1 },
	};
	const token: ConfirmationToken = { confirmedByUser: true, planId: 'plan-secret' };
	const result = makeBatchResult();
	const prepareBatch = vi.fn(async (_inputs: readonly BatchItemInput[]) => {
		order.push('prepare');
		return prepared;
	});
	const summarizePlan = vi.fn(async (_plan: RepairPlan) => {
		order.push('summarize');
		return summary;
	});
	const openExecuteModal = vi.fn(async (_shown: RepairSummary) => {
		order.push('modal');
		return options.modalToken === undefined ? token : options.modalToken;
	});
	const executeBatch = vi.fn(async (received: PreparedBatch, receivedToken: ConfirmationToken) => {
		order.push('execute');
		if (options.execute !== undefined) return options.execute(received, receivedToken);
		return { ok: true as const, value: result };
	});
	const openUndoModal = vi.fn(async (_request: { readonly batchId: string }) => {
		order.push('undo-modal');
		return options.undoConfirmed ?? true;
	});
	const write: UriWriteDeps = {
		prepareBatch,
		summarizePlan,
		openExecuteModal,
		executeBatch,
		openUndoModal,
	};
	return {
		order,
		prepared,
		summary,
		token,
		result,
		write,
		prepareBatch,
		summarizePlan,
		openExecuteModal,
		executeBatch,
		openUndoModal,
	};
}

describe('runConfirmedBatch', () => {
	const prepared = createPreparedBatchStub({ planId: 'plan-secret', batchId: 'batch-1' });
	const summary: RepairSummary = {
		planId: 'plan-secret',
		title: 'Repair: add-reciprocal',
		files: [],
		countsByKind: {},
	};
	const token: ConfirmationToken = { confirmedByUser: true, planId: 'plan-secret' };
	const inputs: BatchItemInput[] = [
		{ suggestion: { kind: 'add-reciprocal', payload: { from: 'a.md', to: 'b.md' } } },
	];

	it('runs prepare, summarize, modal and one execute in exact order and strips planId from the result', async () => {
		const order: string[] = [];
		const result = makeBatchResult();
		const executeBatch = vi.fn(async (received: PreparedBatch, receivedToken: ConfirmationToken) => {
			order.push('execute');
			expect(received).toBe(prepared);
			expect(receivedToken).toBe(token);
			return { ok: true as const, value: result };
		});
		const deps: ConfirmedBatchDeps = {
			prepareBatch: vi.fn(async (received) => {
				order.push('prepare');
				expect(received).toBe(inputs);
				return prepared;
			}),
			summarizePlan: vi.fn(async (plan) => {
				order.push('summarize');
				expect(plan).toBe(prepared.plan);
				return summary;
			}),
			openModal: vi.fn(async (shown) => {
				order.push('modal');
				expect(shown).toBe(summary);
				return token;
			}),
			executeBatch,
		};

		const outcome = await runConfirmedBatch(deps, inputs);

		expect(order).toEqual(['prepare', 'summarize', 'modal', 'execute']);
		expect(deps.prepareBatch).toHaveBeenCalledTimes(1);
		expect(deps.summarizePlan).toHaveBeenCalledTimes(1);
		expect(deps.openModal).toHaveBeenCalledTimes(1);
		expect(executeBatch).toHaveBeenCalledTimes(1);
		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(outcome.value).toEqual(projectBatchResult(result));
			expect(JSON.stringify(outcome.value)).not.toContain('plan-secret');
			expect(JSON.stringify(outcome.value)).not.toContain('planId');
		}
	});

	it('returns cancelled with zero execute calls when the modal is dismissed', async () => {
		const executeBatch = vi.fn(async () => ({ ok: true as const, value: makeBatchResult() }));
		const outcome = await runConfirmedBatch(
			{
				prepareBatch: async () => prepared,
				summarizePlan: async () => summary,
				openModal: async () => null,
				executeBatch,
			},
			inputs,
		);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.error.kind).toBe('cancelled');
		expect(executeBatch).not.toHaveBeenCalled();
	});

	it('turns a prepare throw into a typed error with no modal or execute call', async () => {
		const openModal = vi.fn(async () => token);
		const executeBatch = vi.fn(async () => ({ ok: true as const, value: makeBatchResult() }));
		const outcome = await runConfirmedBatch(
			{
				prepareBatch: async () => {
					throw new Error('prepare exploded');
				},
				summarizePlan: async () => summary,
				openModal,
				executeBatch,
			},
			inputs,
		);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.error.kind).toBe('vault');
			expect((outcome.error as { readonly message?: string }).message).toContain('prepare exploded');
		}
		expect(openModal).not.toHaveBeenCalled();
		expect(executeBatch).not.toHaveBeenCalled();
	});

	it('returns a service confirmation refusal typed with no plan id', async () => {
		const outcome = await runConfirmedBatch(
			{
				prepareBatch: async () => prepared,
				summarizePlan: async () => summary,
				openModal: async () => token,
				executeBatch: async () => ({
					ok: false as const,
					error: {
						kind: 'confirmation_required' as const,
						planId: 'plan-secret',
						message: 'the confirmation token was rejected',
					},
				}),
			},
			inputs,
		);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.error.kind).toBe('confirmation_required');
			expect(JSON.stringify(outcome.error)).not.toContain('plan-secret');
		}
	});

	it('turns an execute rejection into a typed vault error and never rejects', async () => {
		const outcome = await runConfirmedBatch(
			{
				prepareBatch: async () => prepared,
				summarizePlan: async () => summary,
				openModal: async () => token,
				executeBatch: async () => {
					throw new Error('writer died');
				},
			},
			inputs,
		);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.error.kind).toBe('vault');
	});
});

describe('sgh URI handler write ops', () => {
	it('runs prepare, summarize, modal and execute once for op=execute and notices applied counts', async () => {
		const automation = spyAutomation();
		const fakes = createWriteFakes();
		const notifier = createFakeNotifier();
		const output = vi.fn(async () => ({ ok: true as const, path: '.sgh/out.json' }));
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
			write: fakes.write,
			output,
		});

		await handler({ action: 'sgh', op: 'execute', finding: 'f-1' });

		expect(fakes.order.join(',')).toBe('prepare,summarize,modal,execute');
		expect(automation.getSuggestions).toHaveBeenCalledWith({});
		expect(fakes.prepareBatch).toHaveBeenCalledTimes(1);
		const receivedInputs = fakes.prepareBatch.mock.calls[0]?.[0] as readonly BatchItemInput[];
		expect(receivedInputs).toHaveLength(1);
		expect(receivedInputs[0]?.finding?.id).toBe('f-1');
		expect(fakes.executeBatch).toHaveBeenCalledTimes(1);
		expect(fakes.executeBatch).toHaveBeenCalledWith(fakes.prepared, fakes.token);
		expect(automation.executeBatch).not.toHaveBeenCalled();
		expect(output).not.toHaveBeenCalled();
		expect(notifier.messages).toEqual(['Automation execute: 1 applied, 0 failed']);
		expect(JSON.stringify(notifier.messages)).not.toContain('plan-secret');
	});

	it('passes detector, minConfidence and limit through to the facade filter and selection cap', async () => {
		const views = [selectionView('f-1'), selectionView('f-2'), selectionView('f-3')];
		const automation = spyAutomation({
			getSuggestions: vi.fn(() => ({ ok: true as const, value: views })),
		});
		const fakes = createWriteFakes();
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
			write: fakes.write,
		});

		await handler({
			action: 'sgh',
			op: 'execute',
			detector: 'orphan',
			minConfidence: '0.5',
			limit: '2',
		});

		expect(automation.getSuggestions).toHaveBeenCalledWith({ detector: 'orphan', minConfidence: 0.5 });
		const receivedInputs = fakes.prepareBatch.mock.calls[0]?.[0] as readonly BatchItemInput[];
		expect(receivedInputs.map((input) => input.finding?.id)).toEqual(['f-1', 'f-2']);
		expect(fakes.executeBatch).toHaveBeenCalledTimes(1);
	});

	it('cancels execute with a cancelled Notice and zero execute calls when the modal is dismissed', async () => {
		const automation = spyAutomation();
		const fakes = createWriteFakes({ modalToken: null });
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
			write: fakes.write,
		});

		await handler({ action: 'sgh', op: 'execute', finding: 'f-1' });

		expect(fakes.order).toEqual(['prepare', 'summarize', 'modal']);
		expect(fakes.executeBatch).not.toHaveBeenCalled();
		expect(notifier.messages).toEqual(['Automation execute cancelled']);
	});

	it('keeps the modal mandatory even when the prepared batch does not require a service token', async () => {
		const automation = spyAutomation();
		const fakes = createWriteFakes({
			modalToken: null,
			prepared: createPreparedBatchStub({ requiresConfirmation: false }),
		});
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
			write: fakes.write,
		});

		await handler({ action: 'sgh', op: 'execute', finding: 'f-1' });

		expect(fakes.openExecuteModal).toHaveBeenCalledTimes(1);
		expect(fakes.executeBatch).not.toHaveBeenCalled();
		expect(notifier.messages).toEqual(['Automation execute cancelled']);
	});

	it('produces a typed not_found Notice with zero prepare, modal or execute calls when nothing matches', async () => {
		const automation = spyAutomation({
			getSuggestions: vi.fn(() => ({ ok: true as const, value: [] })),
		});
		const fakes = createWriteFakes();
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
			write: fakes.write,
		});

		await handler({ action: 'sgh', op: 'execute', finding: 'missing' });

		expect(notifier.messages).toEqual(['Semantic Graph Healer: automation failed (not_found)']);
		expect(fakes.prepareBatch).not.toHaveBeenCalled();
		expect(fakes.openExecuteModal).not.toHaveBeenCalled();
		expect(fakes.executeBatch).not.toHaveBeenCalled();
	});

	it('rejects token, planId and confirm params and invalid numeric limits before any call', async () => {
		const cases: Record<string, string>[] = [
			{ action: 'sgh', op: 'execute', finding: 'f-1', token: 'forged' },
			{ action: 'sgh', op: 'execute', finding: 'f-1', planId: 'plan-1' },
			{ action: 'sgh', op: 'execute', finding: 'f-1', confirm: 'true' },
			{ action: 'sgh', op: 'undo', batch: 'batch-1', token: 'forged' },
			{ action: 'sgh', op: 'undo', batch: 'batch-1', planId: 'plan-1' },
			{ action: 'sgh', op: 'undo', batch: 'batch-1', confirm: 'true' },
			{ action: 'sgh', op: 'execute', finding: 'f-1', extra: 'x' },
			{ action: 'sgh', op: 'execute', detector: 'orphan', minConfidence: '1.5' },
			{ action: 'sgh', op: 'execute', detector: 'orphan', minConfidence: 'abc' },
			{ action: 'sgh', op: 'execute', detector: 'orphan', limit: '0' },
			{ action: 'sgh', op: 'execute', detector: 'orphan', limit: '201' },
			{ action: 'sgh', op: 'execute', detector: 'orphan', limit: '2.5' },
		];
		for (const params of cases) {
			const automation = spyAutomation();
			const fakes = createWriteFakes();
			const notifier = createFakeNotifier();
			const handler = createSghUriHandler({
				automation,
				notify: (message) => notifier.notify(message),
				write: fakes.write,
			});
			await handler(params);
			expect(notifier.messages).toEqual(['Semantic Graph Healer: automation failed (parse)']);
			noCalls(automation);
			expect(fakes.prepareBatch).not.toHaveBeenCalled();
			expect(fakes.openExecuteModal).not.toHaveBeenCalled();
			expect(fakes.executeBatch).not.toHaveBeenCalled();
			expect(fakes.openUndoModal).not.toHaveBeenCalled();
		}
	});

	it('rejects unsafe, path-like or empty batch ids with a parse Notice and zero calls for undo', async () => {
		const batches = ['', '../secret', 'a/b', 'a\\b', '.', '..', 'bad id', 'bad$id', 'x'.repeat(129)];
		for (const batch of batches) {
			const automation = spyAutomation();
			const fakes = createWriteFakes();
			const notifier = createFakeNotifier();
			const handler = createSghUriHandler({
				automation,
				notify: (message) => notifier.notify(message),
				write: fakes.write,
			});
			await handler({ action: 'sgh', op: 'undo', batch });
			expect(notifier.messages).toEqual(['Semantic Graph Healer: automation failed (parse)']);
			noCalls(automation);
			expect(fakes.openUndoModal).not.toHaveBeenCalled();
		}
	});

	it('opens the undo modal, makes zero undo calls on cancel and notices cancelled', async () => {
		const automation = spyAutomation();
		const fakes = createWriteFakes({ undoConfirmed: false });
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
			write: fakes.write,
		});

		await handler({ action: 'sgh', op: 'undo', batch: 'batch-1' });

		expect(fakes.openUndoModal).toHaveBeenCalledWith({ batchId: 'batch-1' });
		expect(automation.undoBatch).not.toHaveBeenCalled();
		expect(notifier.messages).toEqual(['Automation undo cancelled']);
	});

	it('calls undoBatch once only after confirmation and notices reverted/failed counts', async () => {
		const report: BatchReport = {
			batchId: 'batch-1',
			planId: 'plan-secret',
			state: 'undone',
			files: [
				{ path: 'notes/A.md', outcome: 'restored' },
				{ path: 'notes/B.md', outcome: 'not-found' },
			],
		};
		const automation = spyAutomation({
			undoBatch: vi.fn(async () => ({
				ok: true as const,
				value: report as unknown as AutomationBatchReport,
			})),
		});
		const fakes = createWriteFakes({ undoConfirmed: true });
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
			write: fakes.write,
		});

		await handler({ action: 'sgh', op: 'undo', batch: 'batch-1' });

		expect(fakes.openUndoModal).toHaveBeenCalledWith({ batchId: 'batch-1' });
		expect(automation.undoBatch).toHaveBeenCalledTimes(1);
		expect(automation.undoBatch).toHaveBeenCalledWith('batch-1');
		expect(notifier.messages).toEqual(['Automation undo: 1 reverted, 1 failed']);
		expect(JSON.stringify(notifier.messages)).not.toContain('plan-secret');
	});

	it('turns an undo failure or rejection into one typed Notice', async () => {
		const failing = spyAutomation({
			undoBatch: vi.fn(async () => ({
				ok: false as const,
				error: {
					kind: 'already_undone' as const,
					batchId: 'batch-1',
					message: 'already undone',
				},
			})),
		});
		const failingNotifier = createFakeNotifier();
		const failingFakes = createWriteFakes({ undoConfirmed: true });
		const failingHandler = createSghUriHandler({
			automation: failing,
			notify: (message) => failingNotifier.notify(message),
			write: failingFakes.write,
		});
		await expect(
			failingHandler({ action: 'sgh', op: 'undo', batch: 'batch-1' }),
		).resolves.toBeUndefined();
		expect(failingNotifier.messages).toEqual([
			'Semantic Graph Healer: automation failed (already_undone)',
		]);

		const rejecting = spyAutomation({
			undoBatch: vi.fn(() => Promise.reject(new Error('undo boom'))),
		});
		const rejectingNotifier = createFakeNotifier();
		const rejectingFakes = createWriteFakes({ undoConfirmed: true });
		const rejectingHandler = createSghUriHandler({
			automation: rejecting,
			notify: (message) => rejectingNotifier.notify(message),
			write: rejectingFakes.write,
		});
		await expect(
			rejectingHandler({ action: 'sgh', op: 'undo', batch: 'batch-1' }),
		).resolves.toBeUndefined();
		expect(rejectingNotifier.messages).toEqual([
			'Semantic Graph Healer: automation failed (vault): undo boom',
		]);
	});

	it('writes post-confirmation execute JSON with no planId through the injected .sgh writer only', async () => {
		const automation = spyAutomation();
		const fakes = createWriteFakes();
		const adapter = createFakeOutputAdapter();
		const output = vi.fn((path: string, payload: unknown) =>
			writeAutomationJson(depsFor(adapter), path, payload),
		);
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
			write: fakes.write,
			output,
		});

		await handler({ action: 'sgh', op: 'execute', finding: 'f-1', output: '.sgh/batch.json' });

		expect(output).toHaveBeenCalledTimes(1);
		expect(output.mock.calls[0]?.[0]).toBe('.sgh/batch.json');
		const written = adapter.files.get('.sgh/batch.json') ?? '';
		expect(written).not.toContain('planId');
		expect(written).not.toContain('plan-secret');
		expect(JSON.parse(written)).toEqual(projectBatchResult(fakes.result));
		expect(adapter.calls.every((call) => call.path === '.sgh' || call.path === '.sgh/batch.json')).toBe(true);
		expect(notifier.messages).toEqual(['Automation output saved to .sgh/batch.json']);
	});

	it('writes post-confirmation undo JSON with no planId key through the injected .sgh writer only', async () => {
		const report: BatchReport = {
			batchId: 'batch-1',
			planId: 'plan-secret',
			state: 'undone',
			files: [{ path: 'notes/A.md', outcome: 'restored' }],
		};
		const automation = spyAutomation({
			undoBatch: vi.fn(async () => ({
				ok: true as const,
				value: report as unknown as AutomationBatchReport,
			})),
		});
		const fakes = createWriteFakes({ undoConfirmed: true });
		const adapter = createFakeOutputAdapter();
		const output = vi.fn((path: string, payload: unknown) =>
			writeAutomationJson(depsFor(adapter), path, payload),
		);
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
			write: fakes.write,
			output,
		});

		await handler({ action: 'sgh', op: 'undo', batch: 'batch-1', output: '.sgh/undo.json' });

		expect(output).toHaveBeenCalledTimes(1);
		expect(output.mock.calls[0]?.[0]).toBe('.sgh/undo.json');
		const written = adapter.files.get('.sgh/undo.json') ?? '';
		expect(written).not.toContain('planId');
		expect(written).not.toContain('plan-secret');
		expect(JSON.parse(written)).toEqual({
			batchId: 'batch-1',
			state: 'undone',
			files: [{ path: 'notes/A.md', outcome: 'restored' }],
		});
		expect(adapter.calls.every((call) => call.path === '.sgh' || call.path === '.sgh/undo.json')).toBe(true);
		expect(notifier.messages).toEqual(['Automation output saved to .sgh/undo.json']);
	});

	it('emits one typed Notice and never rejects when the write seam is unavailable', async () => {
		const automation = spyAutomation();
		const notifier = createFakeNotifier();
		const handler = createSghUriHandler({
			automation,
			notify: (message) => notifier.notify(message),
		});

		await expect(
			handler({ action: 'sgh', op: 'execute', finding: 'f-1' }),
		).resolves.toBeUndefined();
		await expect(
			handler({ action: 'sgh', op: 'undo', batch: 'batch-1' }),
		).resolves.toBeUndefined();

		expect(notifier.messages).toEqual([
			'Semantic Graph Healer: automation failed (vault): repair service unavailable',
			'Semantic Graph Healer: automation failed (vault): repair service unavailable',
		]);
		noCalls(automation);
	});

	it('never rejects and emits exactly one typed Notice when prepare, modal, execute or undo modal rejects', async () => {
		const rejectingPrepare = createWriteFakes();
		rejectingPrepare.prepareBatch.mockRejectedValueOnce(new Error('prepare died'));
		const prepareNotifier = createFakeNotifier();
		const prepareHandler = createSghUriHandler({
			automation: spyAutomation(),
			notify: (message) => prepareNotifier.notify(message),
			write: rejectingPrepare.write,
		});
		await expect(
			prepareHandler({ action: 'sgh', op: 'execute', finding: 'f-1' }),
		).resolves.toBeUndefined();
		expect(prepareNotifier.messages).toHaveLength(1);
		expect(prepareNotifier.messages[0]).toContain('automation failed');
		expect(rejectingPrepare.openExecuteModal).not.toHaveBeenCalled();
		expect(rejectingPrepare.executeBatch).not.toHaveBeenCalled();

		const rejectingModal = createWriteFakes();
		rejectingModal.openExecuteModal.mockRejectedValueOnce(new Error('modal died'));
		const modalNotifier = createFakeNotifier();
		const modalHandler = createSghUriHandler({
			automation: spyAutomation(),
			notify: (message) => modalNotifier.notify(message),
			write: rejectingModal.write,
		});
		await expect(
			modalHandler({ action: 'sgh', op: 'execute', finding: 'f-1' }),
		).resolves.toBeUndefined();
		expect(modalNotifier.messages).toHaveLength(1);
		expect(rejectingModal.executeBatch).not.toHaveBeenCalled();

		const rejectingExecute = createWriteFakes({
			execute: async () => {
				throw new Error('execute died');
			},
		});
		const executeNotifier = createFakeNotifier();
		const executeHandler = createSghUriHandler({
			automation: spyAutomation(),
			notify: (message) => executeNotifier.notify(message),
			write: rejectingExecute.write,
		});
		await expect(
			executeHandler({ action: 'sgh', op: 'execute', finding: 'f-1' }),
		).resolves.toBeUndefined();
		expect(executeNotifier.messages).toHaveLength(1);
		expect(executeNotifier.messages[0]).toContain('automation failed');

		const rejectingUndoModal = createWriteFakes();
		rejectingUndoModal.openUndoModal.mockRejectedValueOnce(new Error('undo modal died'));
		const undoNotifier = createFakeNotifier();
		const undoHandler = createSghUriHandler({
			automation: spyAutomation(),
			notify: (message) => undoNotifier.notify(message),
			write: rejectingUndoModal.write,
		});
		await expect(
			undoHandler({ action: 'sgh', op: 'undo', batch: 'batch-1' }),
		).resolves.toBeUndefined();
		expect(undoNotifier.messages).toHaveLength(1);
		expect(undoNotifier.messages[0]).toContain('automation failed');
	});
});
