import { Notice } from 'obsidian';
import type { Command } from 'obsidian';
import type { Suggestion } from './core/detection/types';
import type { BatchItemInput, BatchResult, PreparedBatch } from './core/repair/batch';
import type { RepairError } from './core/repair/repairPlan';
import { toGraphError, withErrorBoundary, type Result } from './model/errors';
import type { CapabilityMatrix } from './services/capabilityMatrix';
import type { ConfirmationToken, RepairSummary } from './ui/repairConfirmationModal';

/**
 * The diagnostics command is core and stays ungated (INT-02). It reports the optional-dependency
 * matrix as a Notice; the notifier is injectable so tests assert the text without the DOM, and
 * the callback is wrapped in an error boundary so a failure surfaces instead of vanishing (T-02-10).
 */
export function buildCommands(
	matrix: CapabilityMatrix,
	notify: (message: string) => void = (message) => new Notice(message),
	/**
	 * Optional extra status line appended to the diagnostics summary (e.g.
	 * a degraded embedding cache), or null for no line. Read at callback
	 * time so it reflects the live state.
	 */
	extraStatus?: () => string | null,
): Command[] {
	return [
		{
			id: 'sgl-run-diagnostics',
			name: 'Run Semantic Graph Diagnostics',
			callback: () => {
				const result = withErrorBoundary(() => matrix.summary());
				if (result.ok) {
					const extra = extraStatus?.();
					notify(
						`Semantic Graph Healer: ${result.value}${extra === null || extra === undefined || extra === '' ? '' : ` ${extra}`}`,
					);
					return;
				}
				const detail = result.error.kind === 'vault' ? `: ${result.error.message}` : '';
				notify(`Semantic Graph Healer: diagnostics failed (${result.error.kind})${detail}`);
			},
		},
	];
}

/**
 * The repair command: resolves the reviewed suggestion, opens the confirmation
 * modal, and only then applies the plan with the token the modal produced. The
 * notifier is injectable so tests assert the text without the DOM, and the whole
 * flow is a bounded promise: a rejection notifies a failure line instead of
 * escaping as an unhandled rejection (T-07-18).
 */
export function buildRepairCommand(
	review: () => Promise<{
		summary: RepairSummary;
		apply: (token: ConfirmationToken) => Promise<string>;
	} | null>,
	openModal: (summary: RepairSummary) => Promise<ConfirmationToken | null>,
	notify: (message: string) => void = (message) => new Notice(message),
): Command {
	return {
		id: 'sgh-repair-suggestion',
		name: 'Repair suggestion for the active note',
		callback: () => {
			void review()
				.then(async (reviewed) => {
					if (reviewed === null) {
						notify('Run detection first');
						return;
					}
					const token = await openModal(reviewed.summary);
					if (token === null) return;
					notify(await reviewed.apply(token));
				})
				.catch((cause: unknown) => {
					const error = toGraphError(cause);
					const detail = error.kind === 'vault' ? `: ${error.message}` : '';
					notify(`Semantic Graph Healer: repair failed (${error.kind})${detail}`);
				});
		},
	};
}

/** Dependencies for {@link buildSemanticLinkCommand}, mirroring the repair command flow. */
export interface SemanticLinkCommandDeps {
	readonly id: string;
	readonly name: string;
	/** Sentence-case line for the empty/unconfigured state (zero writes). */
	readonly emptyMessage: string;
	/**
	 * Optional typed empty line supplier, consulted after the loader
	 * resolves null (e.g. provider-failed vs nothing-close) - falls back to
	 * {@link SemanticLinkCommandDeps.emptyMessage} when absent.
	 */
	readonly emptyMessageFor?: () => string;
	/** Resolves the top semantic suggestion, or null for the empty state. */
	readonly loadSuggestion: () => Promise<Suggestion | null>;
	/** The existing review seam: suggestion in, summary plus token-gated apply out. */
	readonly review: (suggestion: Suggestion) => Promise<{
		summary: RepairSummary;
		apply: (token: ConfirmationToken) => Promise<string>;
	} | null>;
	/** The confirmation modal: summary in, single-use token out (null cancels). */
	readonly openModal: (summary: RepairSummary) => Promise<ConfirmationToken | null>;
	readonly notify?: (message: string) => void;
}

/**
 * A semantic-link command: resolves the top suggestion and drives it through
 * the existing review, confirmation-modal and apply seam - never a second
 * write path. A null resolution (empty or unconfigured) or a null review
 * notifies the sentence-case empty message with zero writes; a rejection
 * notifies a typed failure line instead of escaping (the repair command's
 * bounded-flow discipline).
 */
export function buildSemanticLinkCommand(deps: SemanticLinkCommandDeps): Command {
	const notify = deps.notify ?? ((message: string) => new Notice(message));
	return {
		id: deps.id,
		name: deps.name,
		callback: () => {
			void deps
				.loadSuggestion()
				.then(async (suggestion) => {
					if (suggestion === null) {
						notify(deps.emptyMessageFor?.() ?? deps.emptyMessage);
						return;
					}
					const reviewed = await deps.review(suggestion);
					if (reviewed === null) {
						notify(deps.emptyMessage);
						return;
					}
					const token = await deps.openModal(reviewed.summary);
					if (token === null) return;
					notify(await reviewed.apply(token));
				})
				.catch((cause: unknown) => {
					const error = toGraphError(cause);
					const detail = error.kind === 'vault' ? `: ${error.message}` : '';
					notify(`Semantic Graph Healer: semantic link failed (${error.kind})${detail}`);
				});
		},
	};
}

/** The batch surface the Apply All command drives: prepare once, execute once. */
export interface BatchCommandService {
	prepareBatch(inputs: readonly (BatchItemInput | Suggestion)[]): Promise<PreparedBatch>;
	executeBatch(
		prepared: PreparedBatch,
		token?: ConfirmationToken,
	): Promise<Result<BatchResult, RepairError>>;
}

/**
 * Apply All: the batch leg of the repair command (REP-06). Modal-first like
 * the single repair, through the two-phase handshake: `prepareBatch` composes
 * the ONE prepared plan with zero writes, the confirmation modal mints the
 * single-use token naming `prepared.plan.id` when the batch is destructive,
 * and `executeBatch` runs that plan exactly once - never a per-suggestion
 * apply loop (P8-6). Start/end Notices bound the execution so a batch is
 * never silent (T-08-12); the whole flow is a bounded promise whose
 * rejection notifies a typed failure line instead of escaping unhandled.
 */
export function buildApplyAllCommand(
	loadInputs: () => readonly (BatchItemInput | Suggestion)[],
	service: BatchCommandService,
	openModal: (prepared: PreparedBatch) => Promise<ConfirmationToken | null>,
	notify: (message: string) => void = (message) => new Notice(message),
): Command {
	return {
		id: 'sgh-apply-all',
		name: 'Apply all suggestions',
		callback: () => {
			void (async () => {
				const inputs = loadInputs();
				if (inputs.length === 0) {
					notify(
						'Semantic Graph Healer: apply all found no eligible suggestions (0 skipped) — nothing applied',
					);
					return;
				}
				const prepared = await service.prepareBatch(inputs);
				const pending = prepared.items.filter((item) => item.state === 'pending').length;
				const skipped = prepared.items.filter((item) => item.state === 'skipped').length;
				if (pending === 0) {
					notify(
						`Semantic Graph Healer: apply all found no eligible suggestions (${skipped} skipped) — nothing applied`,
					);
					return;
				}
				let token: ConfirmationToken | undefined;
				if (prepared.requiresConfirmation) {
					const minted = await openModal(prepared);
					if (minted === null) {
						notify('Semantic Graph Healer: apply all cancelled — nothing applied');
						return;
					}
					token = minted;
				}
				notify(`Semantic Graph Healer: applying ${pending} suggestion(s)...`);
				const result = await service.executeBatch(prepared, token);
				if (!result.ok) {
					const message = 'message' in result.error ? result.error.message : undefined;
					notify(
						`Semantic Graph Healer: apply all failed (${result.error.kind})${message !== undefined && message.length > 0 ? `: ${message}` : ''}`,
					);
					return;
				}
				const applied = result.value.items.filter((item) => item.state === 'applied').length;
				const resultSkipped = result.value.items.filter((item) => item.state === 'skipped').length;
				const failed = result.value.items.filter(
					(item) => item.state === 'failed' || item.state === 'conflict',
				).length;
				notify(
					`Semantic Graph Healer: apply all finished — ${applied} applied, ${resultSkipped} skipped${failed > 0 ? `, ${failed} failed` : ''}`,
				);
			})().catch((cause: unknown) => {
				const error = toGraphError(cause);
				const detail = error.kind === 'vault' ? `: ${error.message}` : '';
				notify(`Semantic Graph Healer: apply all failed (${error.kind})${detail}`);
			});
		},
	};
}

/**
 * The full detection pass as a command. The notifier is injectable so tests assert the
 * text without the DOM, and the async run is bounded: a rejection notifies a failure line
 * instead of escaping as an unhandled rejection into Obsidian's dispatcher (T-05-19).
 */
export function buildDetectionCommand(
	run: () => Promise<string>,
	notify: (message: string) => void = (message) => new Notice(message),
): Command {
	return {
		id: 'sgh-run-detection',
		name: 'Run detection (full pass)',
		callback: () => {
			void run().then(
				(message) => notify(message),
				(cause: unknown) => {
					const error = toGraphError(cause);
					const detail = error.kind === 'vault' ? `: ${error.message}` : '';
					notify(`Semantic Graph Healer: detection failed (${error.kind})${detail}`);
				},
			);
		},
	};
}

/**
 * Opens (or reveals) the 3D graph view. The open function owns the leaf and
 * focus handoff; this command only bounds it - a rejection notifies a typed
 * failure line instead of escaping into Obsidian's dispatcher (T-11-14).
 */
export function buildOpen3dCommand(
	open: (focusPath?: string) => Promise<void>,
	notify: (message: string) => void = (message) => new Notice(message),
): Command {
	return {
		id: 'sgh-open-3d',
		name: 'Open 3D graph view',
		callback: () => {
			void open().then(undefined, (cause: unknown) => {
				const error = toGraphError(cause);
				const detail = error.kind === 'vault' ? `: ${error.message}` : '';
				notify(`Semantic Graph Healer: 3D view failed (${error.kind})${detail}`);
			});
		},
	};
}
