/**
 * `obsidian://sgh` URI protocol boundary: strict per-op zod/mini parsing and a
 * bounded, never-rejecting handler over the public automation facade.
 *
 * Every parameter is hostile string input. Unknown ops, unknown/extra keys
 * (including token/planId/confirm) and malformed values emit one typed Notice
 * with zero facade/adapter calls. Read ops map onto the facade; an optional
 * output path routes validated result data through the injected hidden-root
 * JSON writer. Write ops (execute/undo) are intentionally not accepted here.
 */
import * as z from 'zod/mini';
import type { AnalysisReport } from '../core/analysis/types';
import type { Finding, Suggestion } from '../core/detection/types';
import type { BatchItemInput, BatchResult, PreparedBatch } from '../core/repair/batch';
import type { BatchReport, RepairError, RepairPlan } from '../core/repair/repairPlan';
import { err, toGraphError, type GraphError, type Result } from '../model/errors';
import type { ConfirmationToken, RepairSummary } from '../ui/repairConfirmationModal';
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

const envelopeSchema = z.object({
	action: z.literal('sgh'),
	op: z.enum(['analyze', 'suggestions', 'metrics']),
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

// RED stubs - final signatures only; the implementation lands in GREEN.
// Keep the imported types referenced so typecheck stays clean.
export type _WriteStubTypes = [Finding, Suggestion, BatchReport, AutomationBatchReport, SuggestionView, ExecuteSelection];

export function batchInputsFromViews(
	_views: readonly SuggestionView[],
	_selection: ExecuteSelection = {},
): Result<readonly BatchItemInput[], GraphError> {
	return err({ kind: 'not_found', path: 'not implemented' });
}

export async function runConfirmedBatch(
	_deps: ConfirmedBatchDeps,
	_inputs: readonly BatchItemInput[],
): Promise<ConfirmedBatchOutcome> {
	return { ok: false, error: { kind: 'cancelled' } };
}
