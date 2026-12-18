import { App, Notice } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import {
	buildExportAnalysisJsonCommand,
	buildRunAnalysisCommand,
} from '../src/automation/commands';
import type { AnalysisReport } from '../src/core/analysis/types';
import {
	buildApplyAllCommand,
	buildCommands,
	buildDetectionCommand,
	buildOpen3dCommand,
	buildRepairCommand,
	buildSemanticLinkCommand,
} from '../src/commands';
import type { Suggestion, SuggestionKind } from '../src/core/detection/types';
import type {
	BatchItemResult,
	BatchItemState,
	BatchResult,
	PreparedBatch,
} from '../src/core/repair/batch';
import type { Result } from '../src/model/errors';
import type { RepairError } from '../src/core/repair/repairPlan';
import { CapabilityMatrix } from '../src/services/capabilityMatrix';
import type { ConfirmationToken, RepairSummary } from '../src/ui/repairConfirmationModal';
import { createConfiguredApp } from './conftest';
import { makeAnalysisReport } from './automation/fixtures';

/**
 * The public `obsidian.d.ts` has no `App.plugins`; the mock's registry lives behind the same
 * `@unofficial` key the production module reaches through one cast (Pitfall P7).
 */
interface PluginsMock {
	registerPlugin__(id: string, plugin: unknown): void;
}
const pluginsOf = (app: App): PluginsMock => (app as unknown as { plugins: PluginsMock }).plugins;

/** Invoke the one registered diagnostics command through an injected notifier. */
const invokeDiagnostics = (matrix: CapabilityMatrix, notify: (message: string) => void): void => {
	const command = buildCommands(matrix, notify).find((cmd) => cmd.id === 'sgl-run-diagnostics');
	expect(command).toBeDefined();
	command?.callback?.();
};

type NoticeHook = { constructor__(message: DocumentFragment | string, duration?: number): void };
const noticeSpy = () => vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');

describe('buildCommands', () => {
	describe('diagnostics command', () => {
		it('shows a capability summary when every dependency is missing', () => {
			const matrix = new CapabilityMatrix(createConfiguredApp());
			matrix.evaluate();
			const notify = vi.fn();

			invokeDiagnostics(matrix, notify);

			expect(notify).toHaveBeenCalledTimes(1);
			const message = notify.mock.calls[0]?.[0] as string;
			expect(message.startsWith('Semantic Graph Healer: ')).toBe(true);
			expect(message).toContain('0/4 optional dependencies ready');
			expect(message).toContain('Install datacore to enable advanced queries');
		});

		it('counts an api-ready dependency and drops its missing label', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('datacore', {
				manifest: { id: 'datacore', name: 'Datacore', version: '0.1.29' },
				api: {
					tryQuery: (query: string) => {
						void query;
						return Promise.resolve({ successful: true, value: [] });
					},
					page: (path: string) => ({ $path: path }),
				},
			});
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();
			const notify = vi.fn();

			invokeDiagnostics(matrix, notify);

			const message = notify.mock.calls[0]?.[0] as string;
			expect(message).toContain('1/4 optional dependencies ready');
			expect(message).not.toContain('datacore');
		});

		it('constructs an Obsidian Notice through the default notifier', () => {
			const spy = noticeSpy();
			const matrix = new CapabilityMatrix(createConfiguredApp());
			matrix.evaluate();

			const command = buildCommands(matrix).find((cmd) => cmd.id === 'sgl-run-diagnostics');
			command?.callback?.();

			expect(spy).toHaveBeenCalledTimes(1);
			expect((spy.mock.calls[0]?.[0] as string).startsWith('Semantic Graph Healer: ')).toBe(true);
			vi.restoreAllMocks();
		});

		it('appends an extra status line (e.g. degraded embedding cache) to the summary', () => {
			const matrix = new CapabilityMatrix(createConfiguredApp());
			matrix.evaluate();
			const notify = vi.fn();
			const command = buildCommands(
				matrix,
				notify,
				() => 'Embedding cache: disabled (storage quota).',
			).find((cmd) => cmd.id === 'sgl-run-diagnostics');
			command?.callback?.();
			expect(notify).toHaveBeenCalledTimes(1);
			const message = notify.mock.calls[0]?.[0] as string;
			expect(message).toContain('Embedding cache: disabled (storage quota).');
		});

		it('shows an error Notice instead of throwing when the summary fails', () => {
			const matrix = {
				summary: () => {
					throw new Error('boom');
				},
			} as unknown as CapabilityMatrix;
			const notify = vi.fn();

			expect(() => invokeDiagnostics(matrix, notify)).not.toThrow();

			expect(notify).toHaveBeenCalledTimes(1);
			const message = notify.mock.calls[0]?.[0] as string;
			expect(message.startsWith('Semantic Graph Healer: ')).toBe(true);
			expect(message).toContain('diagnostics failed (vault)');
			expect(message).toContain('boom');
		});
	});

	describe('detection command', () => {
		it('registers the detection command with its documented id and name', () => {
			const command = buildDetectionCommand(async () => 'done', vi.fn());

			expect(command.id).toBe('sgh-run-detection');
			expect(command.name).toBe('Run detection (full pass)');
		});

		it('notifies the summary a successful run returns', async () => {
			const notify = vi.fn();
			const command = buildDetectionCommand(async () => 'Detection: 3 findings across 5 notes', notify);

			command.callback?.();

			await vi.waitFor(() =>
				expect(notify).toHaveBeenCalledWith('Detection: 3 findings across 5 notes'),
			);
		});

		it('notifies a failure line instead of throwing when the run rejects', async () => {
			const notify = vi.fn();
			const command = buildDetectionCommand(async () => {
				throw new Error('worker died');
			}, notify);

			expect(() => {
				command.callback?.();
			}).not.toThrow();

			await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
			const message = notify.mock.calls[0]?.[0] as string;
			expect(message).toContain('detection failed');
			expect(message).toContain('worker died');
		});

		it('surfaces the not-ready message when the pipeline has not started', async () => {
			const notify = vi.fn();
			const command = buildDetectionCommand(async () => 'Detection is not ready yet', notify);

			command.callback?.();

			await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Detection is not ready yet'));
		});
	});
});

const summary: RepairSummary = {
	planId: 'plan-command',
	title: 'Repair: add-reciprocal',
	files: [
		{ path: 'A.md', kind: 'append-link', beforeLines: 3, afterLines: 4, destructive: false },
	],
	countsByKind: { 'append-link': 1 },
};

const token: ConfirmationToken = { confirmedByUser: true, planId: 'plan-command' };

describe('buildRepairCommand', () => {
	const fakes = () => {
		const order: string[] = [];
		const apply = vi.fn(async (_received: ConfirmationToken) => {
			order.push('apply');
			return 'Repair applied';
		});
		const review = vi.fn(async () => {
			order.push('review');
			return { summary, apply };
		});
		const openModal = vi.fn(async (_shown: RepairSummary) => {
			order.push('modal');
			return token;
		});
		const notify = vi.fn();
		return { order, apply, review, openModal, notify };
	};

	it('registers the repair command with its documented id and name', () => {
		const { review, openModal, notify } = fakes();

		const command = buildRepairCommand(review, openModal, notify);

		expect(command.id).toBe('sgh-repair-suggestion');
		expect(command.name).toBe('Repair suggestion for the active note');
	});

	it('opens the confirmation modal before applying and passes the token to apply', async () => {
		const { order, apply, review, openModal, notify } = fakes();

		buildRepairCommand(review, openModal, notify).callback?.();

		await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
		expect(order).toEqual(['review', 'modal', 'apply']);
		expect(openModal).toHaveBeenCalledWith(summary);
		expect(apply).toHaveBeenCalledWith(token);
	});

	it('notifies "Run detection first" and opens nothing when no suggestion is available', async () => {
		const notify = vi.fn();
		const openModal = vi.fn(async () => token);
		const apply = vi.fn(async () => 'never');

		buildRepairCommand(async () => null, openModal, notify).callback?.();

		await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Run detection first'));
		expect(openModal).not.toHaveBeenCalled();
		expect(apply).not.toHaveBeenCalled();
	});

	it('never applies when the modal is cancelled', async () => {
		const { apply, review, notify } = fakes();
		const openModal = vi.fn(async () => null);

		buildRepairCommand(review, openModal, notify).callback?.();

		await vi.waitFor(() => expect(openModal).toHaveBeenCalledTimes(1));
		expect(apply).not.toHaveBeenCalled();
	});

	it('notifies a failure line instead of throwing when apply rejects', async () => {
		const { openModal, notify } = fakes();
		const apply = vi.fn(async () => {
			throw new Error('writer died');
		});

		expect(() => {
			buildRepairCommand(async () => ({ summary, apply }), openModal, notify).callback?.();
		}).not.toThrow();

		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		const message = notify.mock.calls[0]?.[0] as string;
		expect(message).toContain('repair failed');
		expect(message).toContain('writer died');
	});
});

describe('buildSemanticLinkCommand', () => {
	const semanticSuggestion: Suggestion = {
		kind: 'add-outgoing-links',
		payload: { note: 'notes/active.md', inboundSample: ['notes/close.md'], edgeKind: 'semantic', score: 1 },
	};

	const fakes = () => {
		const order: string[] = [];
		const apply = vi.fn(async (_received: ConfirmationToken) => {
			order.push('apply');
			return 'Repair applied: 1 file(s)';
		});
		const loadSuggestion = vi.fn(async () => {
			order.push('load');
			return semanticSuggestion;
		});
		const review = vi.fn(async (_suggestion: Suggestion) => {
			order.push('review');
			return { summary, apply };
		});
		const openModal = vi.fn(async (_shown: RepairSummary) => {
			order.push('modal');
			return token;
		});
		const notify = vi.fn();
		return { order, apply, loadSuggestion, review, openModal, notify };
	};

	const depsOf = (f: ReturnType<typeof fakes>) => ({
		id: 'sgh-link-closest-semantic',
		name: 'Link closest semantically related note',
		emptyMessage: 'No semantically close notes found',
		loadSuggestion: f.loadSuggestion,
		review: f.review,
		openModal: f.openModal,
		notify: f.notify,
	});

	it('registers the command with the injected id and name', () => {
		const command = buildSemanticLinkCommand(depsOf(fakes()));
		expect(command.id).toBe('sgh-link-closest-semantic');
		expect(command.name).toBe('Link closest semantically related note');
	});

	it('drives load, review, modal, then apply with the modal token in order', async () => {
		const f = fakes();
		buildSemanticLinkCommand(depsOf(f)).callback?.();
		await vi.waitFor(() => expect(f.apply).toHaveBeenCalledTimes(1));
		expect(f.order).toEqual(['load', 'review', 'modal', 'apply']);
		expect(f.review).toHaveBeenCalledWith(semanticSuggestion);
		expect(f.openModal).toHaveBeenCalledWith(summary);
		expect(f.apply).toHaveBeenCalledWith(token);
	});

	it('notifies the empty message and never reviews when no suggestion resolves', async () => {
		const f = fakes();
		const loadSuggestion = vi.fn(async () => null);
		buildSemanticLinkCommand({ ...depsOf(f), loadSuggestion }).callback?.();
		await vi.waitFor(() => expect(f.notify).toHaveBeenCalledWith('No semantically close notes found'));
		expect(f.review).not.toHaveBeenCalled();
		expect(f.openModal).not.toHaveBeenCalled();
		expect(f.apply).not.toHaveBeenCalled();
	});

	it('notifies the typed empty reason instead of the generic line when the loader reports one', async () => {
		const f = fakes();
		buildSemanticLinkCommand({
			...depsOf(f),
			loadSuggestion: async () => null,
			emptyMessageFor: () => 'Semantic provider failed; no close notes could be ranked',
		}).callback?.();
		await vi.waitFor(() =>
			expect(f.notify).toHaveBeenCalledWith('Semantic provider failed; no close notes could be ranked'),
		);
		expect(f.review).not.toHaveBeenCalled();
	});

	it('notifies the empty message and opens nothing when review rejects the suggestion', async () => {
		const f = fakes();
		const review = vi.fn(async () => null);
		buildSemanticLinkCommand({ ...depsOf(f), review }).callback?.();
		await vi.waitFor(() => expect(f.notify).toHaveBeenCalledWith('No semantically close notes found'));
		expect(f.openModal).not.toHaveBeenCalled();
		expect(f.apply).not.toHaveBeenCalled();
	});

	it('notifies a failure line instead of escaping when the loader rejects', async () => {
		const f = fakes();
		const loadSuggestion = vi.fn(async () => {
			throw new Error('loader died');
		});
		expect(() => {
			buildSemanticLinkCommand({ ...depsOf(f), loadSuggestion }).callback?.();
		}).not.toThrow();
		await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(1));
		const message = f.notify.mock.calls[0]?.[0] as string;
		expect(message).toContain('failed');
		expect(f.review).not.toHaveBeenCalled();
	});
});

const batchSuggestion = (kind: SuggestionKind = 'add-reciprocal'): Suggestion => ({
	kind,
	payload: { source: 'A.md', target: 'B.md' },
});

const batchItem = (state: BatchItemState, kind?: SuggestionKind): BatchItemResult => ({
	suggestion: batchSuggestion(kind),
	state,
	...(state === 'skipped' ? { reason: 'below the confidence gate' } : {}),
});

const preparedBatch = (overrides: {
	requiresConfirmation?: boolean;
	items: readonly BatchItemResult[];
}): PreparedBatch => ({
	plan: {
		id: 'plan-batch-1',
		batchId: 'batch-1',
		reason: { suggestionKind: 'add-reciprocal' },
		steps: [],
	},
	items: overrides.items,
	requiresConfirmation: overrides.requiresConfirmation ?? false,
});

describe('buildApplyAllCommand', () => {
	/**
	 * The fake service mirrors the real two-phase contract (08-01): a token
	 * must name the prepared plan, destructive batches require one, and
	 * exactly one execution projects per-item states from the outcome.
	 */
	const fakes = (prepared: PreparedBatch) => {
		const order: string[] = [];
		const messages: string[] = [];
		const notify = vi.fn<(message: string) => void>((message) => {
			order.push('notify');
			messages.push(message);
		});
		const prepareBatch = vi.fn(async (_inputs: readonly unknown[]) => {
			order.push('prepare');
			return prepared;
		});
		const executeBatch = vi.fn<
			(
				prepared: PreparedBatch,
				token?: ConfirmationToken,
			) => Promise<Result<BatchResult, RepairError>>
		>(async (preparedArg, tokenArg) => {
			order.push('execute');
			if (tokenArg !== undefined && tokenArg.planId !== preparedArg.plan.id) {
				return {
					ok: false,
					error: {
						kind: 'confirmation_required',
						planId: preparedArg.plan.id,
						message: 'the confirmation token was minted for a different plan',
					} satisfies RepairError,
				};
			}
			if (preparedArg.requiresConfirmation && tokenArg === undefined) {
				return {
					ok: false,
					error: {
						kind: 'confirmation_required',
						planId: preparedArg.plan.id,
						message: 'a batch needs the confirmation token from the modal',
					} satisfies RepairError,
				};
			}
			const items = preparedArg.items.map((item) => ({
				...item,
				state: item.state === 'pending' ? 'applied' : item.state,
			}));
			return {
				ok: true,
				value: {
					batchId: preparedArg.plan.batchId,
					planId: preparedArg.plan.id,
					items,
					report: { batchId: preparedArg.plan.batchId, state: 'applied' as const, files: [] },
				},
			};
		});
		const openModal = vi.fn(async (preparedArg: PreparedBatch) => {
			order.push('modal');
			return { confirmedByUser: true as const, planId: preparedArg.plan.id };
		});
		const service = { prepareBatch, executeBatch };
		return { order, messages, notify, prepareBatch, executeBatch, openModal, service };
	};

	const inputs = [{ suggestion: batchSuggestion(), finding: undefined }];

	it('registers the apply-all command with its documented id and name', () => {
		const prepared = preparedBatch({ items: [] });
		const { service, openModal, notify } = fakes(prepared);

		const command = buildApplyAllCommand(() => inputs, service, openModal, notify);

		expect(command.id).toBe('sgh-apply-all');
		expect(command.name).toBe('Apply all suggestions');
	});

	it('notifies zero eligible and never prepares or executes when there are no inputs', async () => {
		const prepared = preparedBatch({ items: [] });
		const { service, prepareBatch, executeBatch, openModal, notify } = fakes(prepared);

		buildApplyAllCommand(() => [], service, openModal, notify).callback?.();

		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		const message = notify.mock.calls[0]?.[0] as string;
		expect(message).toContain('no eligible suggestions');
		expect(prepareBatch).not.toHaveBeenCalled();
		expect(executeBatch).not.toHaveBeenCalled();
		expect(openModal).not.toHaveBeenCalled();
	});

	it('is preview-only when every input is gated out: zero eligible notice, executor untouched', async () => {
		const prepared = preparedBatch({
			items: [batchItem('skipped'), batchItem('skipped', 'break-cycle')],
		});
		const { service, prepareBatch, executeBatch, openModal, notify } = fakes(prepared);

		buildApplyAllCommand(() => inputs, service, openModal, notify).callback?.();

		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		const message = notify.mock.calls[0]?.[0] as string;
		expect(message).toContain('no eligible suggestions');
		expect(message).toContain('2 skipped');
		expect(prepareBatch).toHaveBeenCalledTimes(1);
		expect(executeBatch).not.toHaveBeenCalled();
		expect(openModal).not.toHaveBeenCalled();
	});

	it('prepares once, executes exactly once behind start/end notices, and reports applied/skipped counts', async () => {
		const prepared = preparedBatch({
			items: [batchItem('pending'), batchItem('pending'), batchItem('skipped')],
		});
		const { order, messages, service, prepareBatch, executeBatch, openModal, notify } =
			fakes(prepared);

		buildApplyAllCommand(() => inputs, service, openModal, notify).callback?.();

		await vi.waitFor(() => expect(executeBatch).toHaveBeenCalledTimes(1));
		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));

		expect(prepareBatch).toHaveBeenCalledTimes(1);
		expect(prepareBatch).toHaveBeenCalledWith(inputs);
		expect(executeBatch).toHaveBeenCalledTimes(1);
		expect(executeBatch).toHaveBeenCalledWith(prepared, undefined);
		expect(openModal).not.toHaveBeenCalled();

		// Start notice before the single execution; end notice carries the counts.
		expect(order.indexOf('notify')).toBeLessThan(order.indexOf('execute'));
		expect(messages[0]).toContain('applying');
		const end = messages[messages.length - 1] as string;
		expect(end).toContain('finished');
		expect(end).toContain('2 applied');
		expect(end).toContain('1 skipped');
	});

	it('mints the token for the prepared plan id through the modal before executing a destructive batch', async () => {
		const prepared = preparedBatch({
			requiresConfirmation: true,
			items: [batchItem('pending', 'break-cycle')],
		});
		const { order, service, executeBatch, openModal, notify } = fakes(prepared);

		buildApplyAllCommand(() => inputs, service, openModal, notify).callback?.();

		await vi.waitFor(() => expect(executeBatch).toHaveBeenCalledTimes(1));

		expect(order).toEqual(['prepare', 'modal', 'notify', 'execute', 'notify']);
		expect(openModal).toHaveBeenCalledWith(prepared);
		expect(executeBatch).toHaveBeenCalledWith(prepared, {
			confirmedByUser: true,
			planId: 'plan-batch-1',
		});
		expect(notify).toHaveBeenCalledTimes(2);
	});

	it('never executes when the confirmation modal is cancelled (zero writes)', async () => {
		const prepared = preparedBatch({
			requiresConfirmation: true,
			items: [batchItem('pending', 'break-cycle')],
		});
		const { service, executeBatch, notify } = fakes(prepared);
		const openModal = vi.fn(async () => null);
		const loadInputs = () => inputs;

		buildApplyAllCommand(loadInputs, service, openModal, notify).callback?.();

		await vi.waitFor(() => expect(openModal).toHaveBeenCalledTimes(1));
		await vi.waitFor(() =>
			expect(notify).toHaveBeenCalledWith(expect.stringContaining('cancelled')),
		);
		expect(executeBatch).not.toHaveBeenCalled();
	});

	it('surfaces the typed refusal when the token names a different plan', async () => {
		const prepared = preparedBatch({
			requiresConfirmation: true,
			items: [batchItem('pending', 'break-cycle')],
		});
		const { service, executeBatch, notify } = fakes(prepared);
		const openModal = vi.fn(async () => ({
			confirmedByUser: true as const,
			planId: 'plan-someone-else',
		}));

		buildApplyAllCommand(() => inputs, service, openModal, notify).callback?.();

		await vi.waitFor(() => expect(executeBatch).toHaveBeenCalledTimes(1));
		await vi.waitFor(() =>
			expect(notify).toHaveBeenCalledWith(
				expect.stringContaining('confirmation_required'),
			),
		);
		const failure = notify.mock.calls
			.map(([message]) => message)
			.find((message) => message.includes('failed'));
		expect(failure).toContain('confirmation_required');
		expect(failure).toContain('different plan');
	});

	it('notifies a failure line instead of throwing when execution rejects', async () => {
		const prepared = preparedBatch({ items: [batchItem('pending')] });
		const { service, notify } = fakes(prepared);
		const openModal = vi.fn(async () => null);
		const rejecting = {
			prepareBatch: service.prepareBatch,
			executeBatch: vi.fn(async () => {
				throw new Error('writer died');
			}),
		};

		expect(() => {
			buildApplyAllCommand(() => inputs, rejecting, openModal, notify).callback?.();
		}).not.toThrow();

		await vi.waitFor(() =>
			expect(notify).toHaveBeenCalledWith(expect.stringContaining('apply all failed')),
		);
		const failure = notify.mock.calls
			.map(([message]) => message)
			.find((message) => message.includes('apply all failed'));
		expect(failure).toContain('writer died');
	});
});

describe('automation commands', () => {
	const analysis = makeAnalysisReport();
	const okResult: Result<AnalysisReport> = { ok: true, value: analysis };
	const saved = { ok: true as const, path: '.sgh/analysis.json' };

	it('registers the automation command ids and names', () => {
		const runCommand = buildRunAnalysisCommand(async () => okResult, vi.fn());
		const exportCommand = buildExportAnalysisJsonCommand(
			async () => okResult,
			async () => saved,
			vi.fn(),
		);
		expect(runCommand.id).toBe('sgh-run-analysis');
		expect(exportCommand.id).toBe('sgh-export-analysis-json');
		expect(exportCommand.name).toBe('Export analysis report as JSON');
	});

	it('calls runAnalysis once, writes .sgh/analysis.json through the writer and notices the saved path', async () => {
		const run = vi.fn(async () => okResult);
		const writeJson = vi.fn(async (_path: string, _payload: unknown) => saved);
		const notify = vi.fn();
		buildExportAnalysisJsonCommand(run, writeJson, notify).callback?.();
		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		expect(run).toHaveBeenCalledTimes(1);
		expect(writeJson).toHaveBeenCalledTimes(1);
		expect(writeJson.mock.calls[0]?.[0]).toBe('.sgh/analysis.json');
		expect(writeJson.mock.calls[0]?.[1]).toBe(analysis);
		expect(notify).toHaveBeenCalledWith(
			'Semantic Graph Healer: analysis exported to .sgh/analysis.json',
		);
	});

	it('notifies a typed failure line and makes zero writer calls when analysis fails', async () => {
		const vaultRun = vi.fn(async (): Promise<Result<AnalysisReport>> => ({
			ok: false as const,
			error: { kind: 'vault' as const, message: 'no index yet' },
		}));
		const writeJson = vi.fn(async () => saved);
		const notify = vi.fn();
		buildExportAnalysisJsonCommand(vaultRun, writeJson, notify).callback?.();
		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		expect(writeJson).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith('Semantic Graph Healer: export failed (vault): no index yet');

		const parseRun = vi.fn(async (): Promise<Result<AnalysisReport>> => ({
			ok: false as const,
			error: { kind: 'parse' as const, path: 'p', issues: ['bad'] },
		}));
		const parseWrite = vi.fn(async () => saved);
		const parseNotify = vi.fn();
		buildExportAnalysisJsonCommand(parseRun, parseWrite, parseNotify).callback?.();
		await vi.waitFor(() => expect(parseNotify).toHaveBeenCalledTimes(1));
		expect(parseWrite).not.toHaveBeenCalled();
		expect(parseNotify).toHaveBeenCalledWith('Semantic Graph Healer: export failed (parse)');
	});

	it('notifies a typed failure line when the writer fails or rejects', async () => {
		const run = vi.fn(async () => okResult);
		const notify = vi.fn();
		const failing = buildExportAnalysisJsonCommand(
			run,
			async () => ({
				ok: false as const,
				error: { kind: 'write_failed' as const, path: '.sgh/analysis.json', message: 'disk full' },
			}),
			notify,
		);
		failing.callback?.();
		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		expect(notify).toHaveBeenCalledWith('Semantic Graph Healer: export failed (write_failed)');

		const rejectingNotify = vi.fn();
		const rejecting = buildExportAnalysisJsonCommand(
			run,
			async () => {
				throw new Error('disk full');
			},
			rejectingNotify,
		);
		rejecting.callback?.();
		await vi.waitFor(() => expect(rejectingNotify).toHaveBeenCalledTimes(1));
		expect(rejectingNotify).toHaveBeenCalledWith(
			'Semantic Graph Healer: export failed (vault): disk full',
		);
	});

	it('turns a rejected runAnalysis promise or sync throw into a typed Notice without unhandled rejection', async () => {
		const notify = vi.fn();
		const rejecting = buildExportAnalysisJsonCommand(
			async () => {
				throw new Error('analysis died');
			},
			async () => saved,
			notify,
		);
		expect(() => {
			rejecting.callback?.();
		}).not.toThrow();
		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		expect(notify).toHaveBeenCalledWith(
			'Semantic Graph Healer: export failed (vault): analysis died',
		);

		const syncNotify = vi.fn();
		const syncThrow = buildExportAnalysisJsonCommand(
			() => {
				throw new Error('sync boom');
			},
			async () => saved,
			syncNotify,
		);
		expect(() => {
			syncThrow.callback?.();
		}).not.toThrow();
		await vi.waitFor(() => expect(syncNotify).toHaveBeenCalledTimes(1));
		expect(syncNotify).toHaveBeenCalledWith(
			'Semantic Graph Healer: export failed (vault): sync boom',
		);
	});

	it('notifies a sentence-case success line and bounds failures for buildRunAnalysisCommand', async () => {
		const successNotify = vi.fn();
		buildRunAnalysisCommand(async () => okResult, successNotify).callback?.();
		await vi.waitFor(() => expect(successNotify).toHaveBeenCalledTimes(1));
		expect(successNotify).toHaveBeenCalledWith('Analysis: 42 notes, 137 edges');

		const failureNotify = vi.fn();
		buildRunAnalysisCommand(
			async () => ({
				ok: false as const,
				error: { kind: 'vault' as const, message: 'run failed' },
			}),
			failureNotify,
		).callback?.();
		await vi.waitFor(() => expect(failureNotify).toHaveBeenCalledTimes(1));
		expect(failureNotify).toHaveBeenCalledWith(
			'Semantic Graph Healer: analysis failed (vault): run failed',
		);

		const rejectNotify = vi.fn();
		const rejecting = buildRunAnalysisCommand(
			async () => {
				throw new Error('run died');
			},
			rejectNotify,
		);
		expect(() => {
			rejecting.callback?.();
		}).not.toThrow();
		await vi.waitFor(() => expect(rejectNotify).toHaveBeenCalledTimes(1));
		expect(rejectNotify).toHaveBeenCalledWith(
			'Semantic Graph Healer: analysis failed (vault): run died',
		);

		const syncNotify = vi.fn();
		const syncThrow = buildRunAnalysisCommand(
			() => {
				throw new Error('sync run died');
			},
			syncNotify,
		);
		expect(() => {
			syncThrow.callback?.();
		}).not.toThrow();
		await vi.waitFor(() => expect(syncNotify).toHaveBeenCalledTimes(1));
		expect(syncNotify).toHaveBeenCalledWith(
			'Semantic Graph Healer: analysis failed (vault): sync run died',
		);
	});
});

describe('default notifiers', () => {
	it('repair command constructs a Notice when no notifier is injected', async () => {
		const spy = noticeSpy();
		try {
			const command = buildRepairCommand(
				async () => null,
				async () => null,
			);
			command.callback?.();
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			expect(spy.mock.calls[0]?.[0]).toBe('Run detection first');
		} finally {
			vi.restoreAllMocks();
		}
	});

	it('semantic-link command constructs a Notice when no notifier is injected', async () => {
		const spy = noticeSpy();
		try {
			const command = buildSemanticLinkCommand({
				id: 'sgh-link-closest-semantic',
				name: 'Link closest semantically related note',
				emptyMessage: 'No semantically close notes found',
				loadSuggestion: async () => null,
				review: async () => null,
				openModal: async () => null,
			});
			command.callback?.();
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			expect(spy.mock.calls[0]?.[0]).toBe('No semantically close notes found');
		} finally {
			vi.restoreAllMocks();
		}
	});

	it('detection command constructs a Notice when no notifier is injected', async () => {
		const spy = noticeSpy();
		try {
			const command = buildDetectionCommand(async () => 'Detection complete');
			command.callback?.();
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			expect(spy.mock.calls[0]?.[0]).toBe('Detection complete');
		} finally {
			vi.restoreAllMocks();
		}
	});

	it('3D command constructs a Notice when no notifier is injected', async () => {
		const spy = noticeSpy();
		try {
			const command = buildOpen3dCommand(async () => {
				throw new Error('no leaf');
			});
			command.callback?.();
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			expect(spy.mock.calls[0]?.[0] as string).toContain('3D view failed');
		} finally {
			vi.restoreAllMocks();
		}
	});

	it('apply-all command constructs a Notice when no notifier is injected', async () => {
		const spy = noticeSpy();
		try {
			const prepareBatch = vi.fn();
			const service = {
				prepareBatch,
				executeBatch: vi.fn(),
			} as unknown as Parameters<typeof buildApplyAllCommand>[1];
			const command = buildApplyAllCommand(() => [], service, async () => null);
			command.callback?.();
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			expect(spy.mock.calls[0]?.[0] as string).toContain('found no eligible suggestions');
			expect(prepareBatch).not.toHaveBeenCalled();
		} finally {
			vi.restoreAllMocks();
		}
	});
});
