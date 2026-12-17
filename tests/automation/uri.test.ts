import { describe, expect, it, vi } from 'vitest';
import type {
	AutomationBatchResult,
	HealerAutomationApi,
	MetricsSnapshot,
	SuggestionView,
} from '../../src/automation/api';
import { writeAutomationJson, type OutputWriteDeps } from '../../src/automation/outputWrite';
import { createSghUriHandler } from '../../src/automation/uri';
import type { Result } from '../../src/model/errors';
import type { RepairError } from '../../src/core/repair/repairPlan';
import { createFakeNotifier, createFakeOutputAdapter, type FakeOutputAdapter } from './fakes';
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
