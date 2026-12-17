/**
 * Public automation facade: the narrow five-method contract external scripts
 * read from `app.plugins.getPlugin('semantic-graph-healer').automation`.
 *
 * It is a pure orchestration layer over DetectionService and RepairService:
 * every method returns fresh plain JSON-serializable data or a typed Result
 * envelope, never throws and never emits a Notice. Services, `prepareBatch`,
 * settings and pre-confirmation plan ids never leave this boundary.
 */
import * as z from 'zod/mini';
import type { AnalysisReport } from '../core/analysis/types';
import type { BatchItemInput, BatchItemResult, BatchResult, PreparedBatch } from '../core/repair/batch';
import type { BatchReport, RepairError } from '../core/repair/repairPlan';
import type { DetectionReport, Finding } from '../core/detection/types';
import { err, ok, toGraphError, type Result } from '../model/errors';

/** One finding projected as a plain, freshly allocated suggestion view. */
export interface SuggestionView {
	readonly findingId: string;
	readonly detector: Finding['kind'];
	readonly kind: Finding['suggestion']['kind'];
	readonly confidence: number;
	readonly notes: readonly string[];
	readonly explanation: string;
	readonly suggestion: {
		readonly kind: Finding['suggestion']['kind'];
		readonly payload: Readonly<Record<string, unknown>>;
	};
}

/** Strict suggestion filter accepted by `getSuggestions`. */
export interface SuggestionsFilter {
	readonly kind?: string;
	readonly detector?: string;
	readonly minConfidence?: number;
	readonly note?: string;
}

/** The detection slice of the metrics snapshot. */
export interface MetricsDetection {
	readonly generatedAt: number;
	readonly health: DetectionReport['health'];
	readonly graph: DetectionReport['graph'];
	readonly summary: DetectionReport['summary'];
	readonly metrics: DetectionReport['metrics'];
}

/** Plain metrics snapshot: latest detection slice plus the last analysis report. */
export interface MetricsSnapshot {
	readonly detection: MetricsDetection | null;
	readonly analysis: AnalysisReport | null;
}

/** The public batch report: the service report with `planId` omitted. */
export type AutomationBatchReport = Omit<BatchReport, 'planId'>;

/** The public batch result: undo handle, per-item states and the stripped report. */
export interface AutomationBatchResult {
	readonly batchId: string;
	readonly items: readonly BatchItemResult[];
	readonly report: AutomationBatchReport;
}

/** One executeBatch item: the finding id resolved against the latest report. */
export interface AutomationBatchItem {
	readonly findingId: string;
}

/** Structural subset of DetectionService the facade delegates to. */
export interface AutomationDetection {
	run(): Promise<Result<DetectionReport>>;
	analyze(): Promise<Result<AnalysisReport>>;
	getLastReport(): DetectionReport | null;
}

/** Structural subset of RepairService the facade delegates to. */
export interface AutomationRepair {
	prepareBatch(inputs: readonly (BatchItemInput | Finding['suggestion'])[]): Promise<PreparedBatch>;
	executeBatch(
		prepared: PreparedBatch,
		token?: { readonly confirmedByUser: true; readonly planId: string },
	): Promise<Result<BatchResult, RepairError>>;
	undoBatch(batchId: string): Promise<Result<BatchReport, RepairError>>;
}

/** Injected service getters (lazy so the plugin can build the facade before layout ready). */
export interface AutomationApiDeps {
	readonly getDetection: () => AutomationDetection | null;
	readonly getRepair: () => AutomationRepair | null;
	readonly now?: () => number;
}

/** The five-method public automation contract. */
export interface HealerAutomationApi {
	readonly runAnalysis: () => Promise<Result<AnalysisReport>>;
	readonly getSuggestions: (
		filter?: SuggestionsFilter,
	) => Result<readonly SuggestionView[]>;
	readonly getMetrics: () => Result<
		MetricsSnapshot,
		{ readonly kind: 'not_run' } | ErrorEnvelope
	>;
	readonly executeBatch: (
		items: readonly AutomationBatchItem[],
		token?: { readonly confirmedByUser: true; readonly planId: string },
	) => Promise<Result<AutomationBatchResult, RepairError>>;
	readonly undoBatch: (
		batchId: string,
	) => Promise<Result<AutomationBatchReport, RepairError>>;
}

/** GraphError shape re-declared locally to keep the union readable. */
type ErrorEnvelope =
	| { readonly kind: 'vault'; readonly message: string }
	| { readonly kind: 'not_found'; readonly path: string }
	| { readonly kind: 'parse'; readonly path: string; readonly issues: readonly string[] };

/** Strict filter boundary: unknown keys and wrong value types are parse errors. */
const suggestionsFilterSchema = z.strictObject({
	kind: z.optional(z.string()),
	detector: z.optional(z.string()),
	minConfidence: z.optional(
		z
			.number()
			.check(
				z.refine((value) => Number.isFinite(value)),
				z.gte(0),
				z.lte(1),
			),
	),
	note: z.optional(z.string()),
});

/** Strict batch item boundary, capped at 200 items. */
const batchItemsSchema = z.array(
	z.strictObject({
		findingId: z.string().check(z.minLength(1), z.maxLength(256)),
	}),
);

/** Flattens zod issues into the GraphError parse issue strings. */
function issuesOf(error: {
	issues: ReadonlyArray<{ readonly path: ReadonlyArray<PropertyKey>; readonly message: string }>;
}): string[] {
	return error.issues.map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`);
}

/** True when one finding passes every supplied suggestion filter criterion. */
function matchesFilter(finding: Finding, filter: SuggestionsFilter): boolean {
	if (filter.kind !== undefined && finding.suggestion.kind !== filter.kind) return false;
	if (filter.detector !== undefined && finding.kind !== filter.detector) return false;
	if (filter.minConfidence !== undefined && finding.confidence < filter.minConfidence) return false;
	if (filter.note !== undefined && !finding.notes.includes(filter.note)) return false;
	return true;
}

/** Deep-clones plain report data so callers never alias stored reports. */
function clone<T>(value: T): T {
	return structuredClone(value);
}

/** Message text for an unknown thrown failure, matching the vault-error normalizer. */
function errorMessage(cause: unknown): string {
	if (cause instanceof Error) return cause.message;
	if (typeof cause === 'string') return cause;
	return 'Unknown automation error';
}

/** Projects one finding into a fresh plain SuggestionView. */
function toSuggestionView(finding: Finding): SuggestionView {
	return {
		findingId: finding.id,
		detector: finding.kind,
		kind: finding.suggestion.kind,
		confidence: finding.confidence,
		notes: [...finding.notes],
		explanation: finding.explanation,
		suggestion: {
			kind: finding.suggestion.kind,
			payload: clone(finding.suggestion.payload),
		},
	};
}

/** Projects one batch item into a fresh plain copy. */
function projectBatchItem(item: BatchItemResult): BatchItemResult {
	return {
		suggestion: {
			kind: item.suggestion.kind,
			payload: clone(item.suggestion.payload),
		},
		state: item.state,
		...(item.reason === undefined ? {} : { reason: item.reason }),
		...(item.files === undefined ? {} : { files: [...item.files] }),
	};
}

/** Projects a BatchReport with `planId` omitted and every nested array copied. */
export function projectBatchReport(report: BatchReport): AutomationBatchReport {
	return {
		batchId: report.batchId,
		state: report.state,
		files: report.files.map((file) => ({ ...file })),
		...(report.message === undefined ? {} : { message: report.message }),
	};
}

/** Projects a service BatchResult into the public envelope with `planId` stripped. */
export function projectBatchResult(result: BatchResult): AutomationBatchResult {
	return {
		batchId: result.batchId,
		items: result.items.map(projectBatchItem),
		report: projectBatchReport(result.report),
	};
}

/** Normalizes a RepairError so no pre-confirmation plan id leaks and nested reports are projected. */
function normalizeRepairError(error: RepairError): RepairError {
	const copy = clone(error) as Record<string, unknown>;
	if (copy.kind === 'confirmation_required') copy.planId = '';
	if (typeof copy.report === 'object' && copy.report !== null) {
		copy.report = projectBatchReport(copy.report as BatchReport);
	}
	return copy as unknown as RepairError;
}

/**
 * Creates the public facade over injected service getters. The returned
 * object is frozen-literal: exactly the five methods, no own or inherited
 * service, setting or prepared-plan surface.
 */
export function createAutomationApi(deps: AutomationApiDeps): HealerAutomationApi {
	let inFlight: Promise<Result<AnalysisReport>> | null = null;
	let lastAnalysis: AnalysisReport | null = null;
	let lastDetection: DetectionReport | null = null;

	const runAnalysis = (): Promise<Result<AnalysisReport>> => {
		if (inFlight !== null) return inFlight.then(cloneResult);
		const work = (async (): Promise<Result<AnalysisReport>> => {
			try {
				const detection = deps.getDetection();
				if (detection === null) {
					return err({ kind: 'vault', message: 'detection service unavailable' });
				}
				const detected = await detection.run();
				if (!detected.ok) return detected;
				lastDetection = clone(detected.value);
				const analyzed = await detection.analyze();
				if (!analyzed.ok) return analyzed;
				lastAnalysis = clone(analyzed.value);
				return ok(analyzed.value);
			} catch (cause) {
				return err(toGraphError(cause));
			}
		})();
		inFlight = work;
		return work.then((result) => {
			if (inFlight === work) inFlight = null;
			return cloneResult(result);
		});
	};

	const cloneResult = (result: Result<AnalysisReport>): Result<AnalysisReport> =>
		result.ok ? ok(clone(result.value)) : err(result.error);

	const getSuggestions = (filter?: SuggestionsFilter): Result<readonly SuggestionView[]> => {
		try {
			let parsedFilter: SuggestionsFilter = {};
			if (filter !== undefined) {
				const parsed = suggestionsFilterSchema.safeParse(filter);
				if (!parsed.success) {
					return err({
						kind: 'parse',
						path: 'automation:suggestions',
						issues: issuesOf(parsed.error),
					});
				}
				parsedFilter = parsed.data;
			}
			const detection = deps.getDetection();
			const report = detection?.getLastReport() ?? null;
			if (report === null) return ok([]);
			return ok(
				report.findings
					.filter((finding) => matchesFilter(finding, parsedFilter))
					.map(toSuggestionView),
			);
		} catch (cause) {
			return err(toGraphError(cause));
		}
	};

	const getMetrics = (): Result<MetricsSnapshot, { readonly kind: 'not_run' } | ErrorEnvelope> => {
		try {
			const detection = deps.getDetection();
			const report = detection?.getLastReport() ?? lastDetection;
			const analysis = lastAnalysis;
			if (report === null && analysis === null) return err({ kind: 'not_run' });
			const detectionSlice: MetricsDetection | null =
				report === null
					? null
					: {
							generatedAt: report.generatedAt,
							health: clone(report.health),
							graph: clone(report.graph),
							summary: clone(report.summary),
							metrics: clone(report.metrics),
						};
			return ok({
				detection: detectionSlice,
				analysis: analysis === null ? null : clone(analysis),
			});
		} catch (cause) {
			return err(toGraphError(cause));
		}
	};

	const executeBatch = async (
		items: readonly AutomationBatchItem[],
		token?: { readonly confirmedByUser: true; readonly planId: string },
	): Promise<Result<AutomationBatchResult, RepairError>> => {
		try {
			const parsedItems = batchItemsSchema.safeParse(items);
			if (
				!parsedItems.success ||
				parsedItems.data.length === 0 ||
				parsedItems.data.length > 200
			) {
				return err({ kind: 'vault', message: 'invalid batch input' });
			}
			const detection = deps.getDetection();
			const report = detection?.getLastReport() ?? lastDetection;
			const findings = new Map<string, Finding>();
			for (const finding of report?.findings ?? []) findings.set(finding.id, finding);
			const inputs: BatchItemInput[] = [];
			for (const item of parsedItems.data) {
				const finding = findings.get(item.findingId);
				if (finding === undefined) {
					return err({
						kind: 'not_found',
						path: item.findingId,
						message: `finding ${item.findingId} is not in the last report`,
					});
				}
				inputs.push({
					suggestion: clone(finding.suggestion),
					finding: clone(finding),
				});
			}
			const repair = deps.getRepair();
			if (repair === null) {
				return err({ kind: 'vault', message: 'repair service unavailable' });
			}
			const prepared = await repair.prepareBatch(inputs);
			if (prepared.requiresConfirmation && token === undefined) {
				return err({
					kind: 'confirmation_required',
					planId: '',
					message: 'confirmation required for a destructive batch',
				});
			}
			const executed = await repair.executeBatch(prepared, token);
			if (!executed.ok) return err(normalizeRepairError(executed.error));
			return { ok: true, value: projectBatchResult(executed.value) };
		} catch (cause) {
			return err({ kind: 'vault', message: errorMessage(cause) });
		}
	};

	const undoBatch = async (
		batchId: string,
	): Promise<Result<AutomationBatchReport, RepairError>> => {
		try {
			const trimmed = typeof batchId === 'string' ? batchId.trim() : '';
			if (
				trimmed === '' ||
				trimmed.length > 128 ||
				!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(trimmed)
			) {
				return err({ kind: 'vault', message: 'invalid batch id' });
			}
			const repair = deps.getRepair();
			if (repair === null) {
				return err({ kind: 'vault', message: 'repair service unavailable' });
			}
			const undone = await repair.undoBatch(trimmed);
			if (!undone.ok) return err(normalizeRepairError(undone.error));
			return { ok: true, value: projectBatchReport(undone.value) };
		} catch (cause) {
			return err({ kind: 'vault', message: errorMessage(cause) });
		}
	};

	return Object.freeze({
		runAnalysis,
		getSuggestions,
		getMetrics,
		executeBatch,
		undoBatch,
	});
}
