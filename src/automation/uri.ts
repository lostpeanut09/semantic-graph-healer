/**
 * `obsidian://sgh` URI protocol boundary: strict per-op zod/mini parsing and a
 * bounded, never-rejecting handler over the public automation facade.
 *
 * Every parameter is hostile string input. Unknown ops, unknown/extra keys
 * (including token/planId/confirm) and malformed values emit one typed Notice
 * with zero facade/adapter calls. Read ops map onto the facade; an optional
 * output path routes validated result data through the injected hidden-root
 * JSON writer. Write ops (`execute`/`undo`) are always gated by an in-app
 * confirmation flow: a URI alone can never mutate the vault (T-12-07).
 */
import * as z from 'zod/mini';
import type { AnalysisReport } from '../core/analysis/types';
import type { Finding, Suggestion } from '../core/detection/types';
import type { BatchItemInput, BatchResult, PreparedBatch } from '../core/repair/batch';
import type { BatchReport, RepairError, RepairPlan } from '../core/repair/repairPlan';
import { err, ok, toGraphError, type GraphError, type Result } from '../model/errors';
import type { ConfirmationToken, RepairSummary } from '../ui/repairConfirmationModal';
import { projectBatchReport, projectBatchResult } from './api';
import type {
	AutomationBatchReport,
	AutomationBatchResult,
	HealerAutomationApi,
	MetricsSnapshot,
	SuggestionView,
	SuggestionsFilter,
} from './api';
import type { OutputWriteResult } from './outputWrite';

/** The registered `obsidian://sgh` handler: accepts protocol params, never rejects. */
export type SghUriHandler = (params: Record<string, unknown>) => Promise<void>;

/** The optional selection for converting suggestion views into batch inputs. */
export interface ExecuteSelection {
	readonly findingId?: string;
	readonly limit?: number;
}

/** The confirmation-gated write seam the URI handler binds to the plugin. */
export interface UriWriteDeps {
	readonly prepareBatch: (inputs: readonly BatchItemInput[]) => Promise<PreparedBatch>;
	readonly summarizePlan: (plan: RepairPlan) => Promise<RepairSummary>;
	readonly openExecuteModal: (summary: RepairSummary) => Promise<ConfirmationToken | null>;
	readonly executeBatch: (
		prepared: PreparedBatch,
		token: ConfirmationToken,
	) => Promise<Result<BatchResult, RepairError>>;
	readonly openUndoModal: (request: { readonly batchId: string }) => Promise<boolean>;
}

/** Dependencies for {@link createSghUriHandler}. */
export interface UriHandlerDeps {
	readonly automation: HealerAutomationApi;
	readonly notify: (message: string) => void;
	/** Injected hidden-root JSON writer: receives the validated facade value. */
	readonly output?: (path: string, payload: unknown) => Promise<OutputWriteResult>;
	/** Injected confirmation-gated write seam; absent means write ops are refused. */
	readonly write?: UriWriteDeps;
}

/** Dependencies for {@link runConfirmedBatch}. */
export interface ConfirmedBatchDeps {
	readonly prepareBatch: (inputs: readonly BatchItemInput[]) => Promise<PreparedBatch>;
	readonly summarizePlan: (plan: RepairPlan) => Promise<RepairSummary>;
	readonly openModal: (summary: RepairSummary) => Promise<ConfirmationToken | null>;
	readonly executeBatch: (
		prepared: PreparedBatch,
		token: ConfirmationToken,
	) => Promise<Result<BatchResult, RepairError>>;
}

/** Typed failure of a confirmation-gated batch: cancelled, a GraphError or a RepairError. */
export type ConfirmedBatchFailure = { readonly kind: 'cancelled' } | GraphError | RepairError;

/** Outcome of {@link runConfirmedBatch}: projected plain data or a typed failure. */
export type ConfirmedBatchOutcome =
	| { readonly ok: true; readonly value: AutomationBatchResult }
	| { readonly ok: false; readonly error: ConfirmedBatchFailure };

const PARSE_NOTICE = 'Semantic Graph Healer: automation failed (parse)';
const DEFAULT_SELECTION_LIMIT = 50;
const MAX_SELECTION_LIMIT = 200;
const BATCH_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const envelopeSchema = z.object({
	action: z.literal('sgh'),
	op: z.enum(['analyze', 'suggestions', 'metrics', 'execute', 'undo']),
});

const commonShape = {
	action: z.literal('sgh'),
	vault: z.optional(z.string().check(z.maxLength(256))),
	output: z.optional(z.string().check(z.maxLength(1024))),
};

/** Numeric string parsed to a finite number in [0, 1]; everything else is a parse failure. */
const minConfidenceSchema = z.pipe(
	z.string().check(
		z.maxLength(32),
		z.refine((raw) => {
			const trimmed = raw.trim();
			if (trimmed === '') return false;
			const value = Number(trimmed);
			return Number.isFinite(value) && value >= 0 && value <= 1;
		}, 'minConfidence must be a number between 0 and 1'),
	),
	z.transform((raw) => Number(raw.trim())),
);

/** Integer string parsed to a finite number in [1, 200]; everything else is a parse failure. */
const limitSchema = z.pipe(
	z.string().check(
		z.maxLength(8),
		z.refine((raw) => {
			const trimmed = raw.trim();
			if (!/^\d+$/.test(trimmed)) return false;
			const value = Number(trimmed);
			return Number.isInteger(value) && value >= 1 && value <= MAX_SELECTION_LIMIT;
		}, 'limit must be an integer between 1 and 200'),
	),
	z.transform((raw) => Number(raw.trim())),
);

const analyzeSchema = z.strictObject({
	...commonShape,
	op: z.literal('analyze'),
});

const metricsSchema = z.strictObject({
	...commonShape,
	op: z.literal('metrics'),
});

const suggestionsSchema = z.strictObject({
	...commonShape,
	op: z.literal('suggestions'),
	kind: z.optional(z.string().check(z.maxLength(1024))),
	detector: z.optional(z.string().check(z.maxLength(1024))),
	note: z.optional(z.string().check(z.maxLength(1024))),
	minConfidence: z.optional(minConfidenceSchema),
});

const executeSchema = z.strictObject({
	...commonShape,
	op: z.literal('execute'),
	finding: z.optional(z.string().check(z.minLength(1), z.maxLength(128))),
	detector: z.optional(z.string().check(z.minLength(1), z.maxLength(64))),
	minConfidence: z.optional(minConfidenceSchema),
	limit: z.optional(limitSchema),
});

const undoSchema = z.strictObject({
	...commonShape,
	op: z.literal('undo'),
	batch: z.string().check(
		z.maxLength(128),
		z.refine(
			(raw) => BATCH_ID_PATTERN.test(raw) && raw !== '.' && raw !== '..',
			'batch must be a safe batch id',
		),
	),
});

/** Formats one typed failure Notice; only vault errors carry their message detail. */
function failureNotice(error: { readonly kind: string; readonly message?: string }): string {
	const detail = error.kind === 'vault' && error.message !== undefined ? `: ${error.message}` : '';
	return `Semantic Graph Healer: automation failed (${error.kind})${detail}`;
}

function metricsSummary(value: MetricsSnapshot): string {
	const detection =
		value.detection === null
			? 'not_run'
			: `${value.detection.graph.nodes} notes, ${value.detection.graph.edges} edges`;
	const analysis =
		value.analysis === null
			? 'not_run'
			: `${value.analysis.summary.notes} notes, ${value.analysis.summary.edges} edges`;
	return `Metrics: detection ${detection}; analysis ${analysis}`;
}

/** Strips any pre-confirmation plan id and projects nested reports on a service error. */
function projectRepairError(error: RepairError): RepairError {
	const copy = { ...error } as Record<string, unknown>;
	if (copy.kind === 'confirmation_required') copy.planId = '';
	if (typeof copy.report === 'object' && copy.report !== null) {
		copy.report = projectBatchReport(copy.report as BatchReport);
	}
	return copy as unknown as RepairError;
}

/** Applied/failed suggestion counts for the execute Notice (no ids or plan ids). */
function executeSummary(result: AutomationBatchResult): string {
	let applied = 0;
	let failed = 0;
	for (const item of result.items) {
		if (item.state === 'applied') applied += 1;
		else if (item.state === 'failed' || item.state === 'conflict') failed += 1;
	}
	return `Automation execute: ${applied} applied, ${failed} failed`;
}

/** Reverted/failed file counts for the undo Notice (no ids or plan ids). */
function undoSummary(report: AutomationBatchReport): string {
	let reverted = 0;
	let failed = 0;
	for (const file of report.files) {
		if (file.outcome === 'restored' || file.outcome === 'already-restored') reverted += 1;
		else failed += 1;
	}
	return `Automation undo: ${reverted} reverted, ${failed} failed`;
}

/**
 * Delivers one ok facade value as either the summary Notice or the hidden-root
 * JSON file. A writer failure or rejection becomes one typed Notice and never
 * escapes; no raw URI parameter value is echoed in a failure line.
 */
async function deliver(
	deps: UriHandlerDeps,
	outputPath: string | undefined,
	payload: unknown,
	summary: () => string,
): Promise<void> {
	if (outputPath === undefined) {
		deps.notify(summary());
		return;
	}
	if (deps.output === undefined) {
		deps.notify('Semantic Graph Healer: automation failed (write_failed)');
		return;
	}
	let written: OutputWriteResult;
	try {
		written = await deps.output(outputPath, payload);
	} catch {
		deps.notify('Semantic Graph Healer: automation failed (write_failed)');
		return;
	}
	if (!written.ok) {
		deps.notify(failureNotice(written.error));
		return;
	}
	deps.notify(`Automation output saved to ${written.path}`);
}

function filterOf(parsed: {
	readonly kind?: string | undefined;
	readonly detector?: string | undefined;
	readonly minConfidence?: number | undefined;
	readonly note?: string | undefined;
}): SuggestionsFilter {
	return {
		...(parsed.kind === undefined ? {} : { kind: parsed.kind }),
		...(parsed.detector === undefined ? {} : { detector: parsed.detector }),
		...(parsed.minConfidence === undefined ? {} : { minConfidence: parsed.minConfidence }),
		...(parsed.note === undefined ? {} : { note: parsed.note }),
	};
}

/**
 * Rebuilds the pinned inverse of the facade's SuggestionView projection into
 * batch inputs (one Finding plus its Suggestion per view), filters by exact
 * finding id, keeps canonical order and caps the selection (default 50, max
 * 200). Zero matches is a typed not_found with zero inputs.
 */
export function batchInputsFromViews(
	views: readonly SuggestionView[],
	selection: ExecuteSelection = {},
): Result<readonly BatchItemInput[], GraphError> {
	const requestedLimit = selection.limit ?? DEFAULT_SELECTION_LIMIT;
	const limit = Number.isFinite(requestedLimit)
		? Math.min(Math.max(1, Math.floor(requestedLimit)), MAX_SELECTION_LIMIT)
		: DEFAULT_SELECTION_LIMIT;
	const matched =
		selection.findingId === undefined
			? views
			: views.filter((view) => view.findingId === selection.findingId);
	if (matched.length === 0) {
		return err({ kind: 'not_found', path: selection.findingId ?? 'selection' });
	}
	const inputs = matched.slice(0, limit).map((view): BatchItemInput => {
		const suggestion: Suggestion = {
			kind: view.suggestion.kind,
			payload: { ...view.suggestion.payload },
		};
		const finding: Finding = {
			id: view.findingId,
			kind: view.detector,
			confidence: view.confidence,
			notes: [...view.notes],
			explanation: view.explanation,
			suggestion: { kind: view.suggestion.kind, payload: { ...view.suggestion.payload } },
		};
		return { suggestion, finding };
	});
	return ok(inputs);
}

/**
 * The one confirmation-gated write handshake shared by URI execute:
 * prepareBatch -> summarizePlan -> openModal -> executeBatch exactly once.
 * A dismissed modal returns cancelled with zero execute calls; every throw
 * becomes a typed failure, and no plan id (nor a projected BatchResult) leaves
 * this function outside the summary handed to the modal.
 */
export async function runConfirmedBatch(
	deps: ConfirmedBatchDeps,
	inputs: readonly BatchItemInput[],
): Promise<ConfirmedBatchOutcome> {
	try {
		const prepared = await deps.prepareBatch(inputs);
		const summary = await deps.summarizePlan(prepared.plan);
		const token = await deps.openModal(summary);
		if (token === null) return { ok: false, error: { kind: 'cancelled' } };
		const executed = await deps.executeBatch(prepared, token);
		if (!executed.ok) return { ok: false, error: projectRepairError(executed.error) };
		return { ok: true, value: projectBatchResult(executed.value) };
	} catch (cause) {
		return { ok: false, error: toGraphError(cause) };
	}
}

async function route(deps: UriHandlerDeps, raw: Record<string, unknown>): Promise<void> {
	const envelope = envelopeSchema.safeParse(raw);
	if (!envelope.success) {
		deps.notify(PARSE_NOTICE);
		return;
	}
	switch (envelope.data.op) {
		case 'analyze': {
			const parsed = analyzeSchema.safeParse(raw);
			if (!parsed.success) {
				deps.notify(PARSE_NOTICE);
				return;
			}
			let result: Awaited<ReturnType<HealerAutomationApi['runAnalysis']>>;
			try {
				result = await deps.automation.runAnalysis();
			} catch (cause) {
				deps.notify(failureNotice(toGraphError(cause)));
				return;
			}
			if (!result.ok) {
				deps.notify(failureNotice(result.error));
				return;
			}
			const value: AnalysisReport = result.value;
			await deliver(
				deps,
				parsed.data.output,
				value,
				() => `Analysis: ${value.summary.notes} notes, ${value.summary.edges} edges`,
			);
			return;
		}
		case 'suggestions': {
			const parsed = suggestionsSchema.safeParse(raw);
			if (!parsed.success) {
				deps.notify(PARSE_NOTICE);
				return;
			}
			let result: ReturnType<HealerAutomationApi['getSuggestions']>;
			try {
				result = deps.automation.getSuggestions(filterOf(parsed.data));
			} catch (cause) {
				deps.notify(failureNotice(toGraphError(cause)));
				return;
			}
			if (!result.ok) {
				deps.notify(failureNotice(result.error));
				return;
			}
			const value = result.value;
			await deliver(
				deps,
				parsed.data.output,
				value,
				() => `Suggestions: ${value.length} suggestion(s)`,
			);
			return;
		}
		case 'metrics': {
			const parsed = metricsSchema.safeParse(raw);
			if (!parsed.success) {
				deps.notify(PARSE_NOTICE);
				return;
			}
			let result: ReturnType<HealerAutomationApi['getMetrics']>;
			try {
				result = deps.automation.getMetrics();
			} catch (cause) {
				deps.notify(failureNotice(toGraphError(cause)));
				return;
			}
			if (!result.ok) {
				deps.notify(failureNotice(result.error));
				return;
			}
			const value = result.value;
			await deliver(deps, parsed.data.output, value, () => metricsSummary(value));
			return;
		}
		case 'execute': {
			const parsed = executeSchema.safeParse(raw);
			if (
				!parsed.success ||
				(parsed.data.finding === undefined && parsed.data.detector === undefined)
			) {
				deps.notify(PARSE_NOTICE);
				return;
			}
			const write = deps.write;
			if (write === undefined) {
				deps.notify(failureNotice({ kind: 'vault', message: 'repair service unavailable' }));
				return;
			}
			let suggestions: ReturnType<HealerAutomationApi['getSuggestions']>;
			try {
				suggestions = deps.automation.getSuggestions(
					filterOf({ detector: parsed.data.detector, minConfidence: parsed.data.minConfidence }),
				);
			} catch (cause) {
				deps.notify(failureNotice(toGraphError(cause)));
				return;
			}
			if (!suggestions.ok) {
				deps.notify(failureNotice(suggestions.error));
				return;
			}
			const selection = batchInputsFromViews(suggestions.value, {
				...(parsed.data.finding === undefined ? {} : { findingId: parsed.data.finding }),
				...(parsed.data.limit === undefined ? {} : { limit: parsed.data.limit }),
			});
			if (!selection.ok) {
				deps.notify(failureNotice(selection.error));
				return;
			}
			const outcome = await runConfirmedBatch(
				{
					prepareBatch: write.prepareBatch,
					summarizePlan: write.summarizePlan,
					openModal: write.openExecuteModal,
					executeBatch: write.executeBatch,
				},
				selection.value,
			);
			if (!outcome.ok) {
				if (outcome.error.kind === 'cancelled') deps.notify('Automation execute cancelled');
				else deps.notify(failureNotice(outcome.error));
				return;
			}
			await deliver(deps, parsed.data.output, outcome.value, () => executeSummary(outcome.value));
			return;
		}
		case 'undo': {
			const parsed = undoSchema.safeParse(raw);
			if (!parsed.success) {
				deps.notify(PARSE_NOTICE);
				return;
			}
			const write = deps.write;
			if (write === undefined) {
				deps.notify(failureNotice({ kind: 'vault', message: 'repair service unavailable' }));
				return;
			}
			let confirmed: boolean;
			try {
				confirmed = await write.openUndoModal({ batchId: parsed.data.batch });
			} catch (cause) {
				deps.notify(failureNotice(toGraphError(cause)));
				return;
			}
			if (!confirmed) {
				deps.notify('Automation undo cancelled');
				return;
			}
			let undone: Awaited<ReturnType<HealerAutomationApi['undoBatch']>>;
			try {
				undone = await deps.automation.undoBatch(parsed.data.batch);
			} catch (cause) {
				deps.notify(failureNotice(toGraphError(cause)));
				return;
			}
			if (!undone.ok) {
				deps.notify(failureNotice(projectRepairError(undone.error)));
				return;
			}
			const projected = projectBatchReport(undone.value);
			await deliver(deps, parsed.data.output, projected, () => undoSummary(projected));
			return;
		}
	}
}

/** Creates the single `sgh` protocol handler; the returned promise always resolves. */
export function createSghUriHandler(deps: UriHandlerDeps): SghUriHandler {
	const safeNotify = (message: string): void => {
		try {
			deps.notify(message);
		} catch {
			// A throwing notifier must never reject the protocol dispatcher promise.
		}
	};
	const safeDeps: UriHandlerDeps = { ...deps, notify: safeNotify };
	return (params: Record<string, unknown>) => {
		return (async () => {
			try {
				await route(safeDeps, params);
			} catch (cause) {
				safeNotify(failureNotice(toGraphError(cause)));
			}
		})();
	};
}
