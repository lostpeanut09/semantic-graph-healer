/**
 * RED stub - final signatures only; the implementation lands in GREEN.
 */
import type { AnalysisReport } from '../core/analysis/types';
import type {
	BatchItemResult,
	BatchResult,
	PreparedBatch,
} from '../core/repair/batch';
import type { BatchReport, RepairError } from '../core/repair/repairPlan';
import type { DetectionReport, Finding } from '../core/detection/types';
import type { Result } from '../model/errors';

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

export interface SuggestionsFilter {
	readonly kind?: string;
	readonly detector?: string;
	readonly minConfidence?: number;
	readonly note?: string;
}

export interface MetricsDetection {
	readonly generatedAt: number;
	readonly health: DetectionReport['health'];
	readonly graph: DetectionReport['graph'];
	readonly summary: DetectionReport['summary'];
	readonly metrics: DetectionReport['metrics'];
}

export interface MetricsSnapshot {
	readonly detection: MetricsDetection | null;
	readonly analysis: AnalysisReport | null;
}

export type AutomationBatchReport = Omit<BatchReport, 'planId'>;

export interface AutomationBatchResult {
	readonly batchId: string;
	readonly items: readonly BatchItemResult[];
	readonly report: AutomationBatchReport;
}

export interface AutomationBatchItem {
	readonly findingId: string;
}

export interface AutomationDetection {
	run(): Promise<Result<DetectionReport>>;
	analyze(): Promise<Result<AnalysisReport>>;
	getLastReport(): DetectionReport | null;
}

export interface AutomationRepair {
	prepareBatch(
		inputs: readonly { readonly suggestion: Finding['suggestion']; readonly finding?: Finding }[],
	): Promise<PreparedBatch>;
	executeBatch(
		prepared: PreparedBatch,
		token?: unknown,
	): Promise<Result<BatchResult, RepairError>>;
	undoBatch(batchId: string): Promise<Result<BatchReport, RepairError>>;
}

export interface AutomationApiDeps {
	readonly getDetection: () => AutomationDetection | null;
	readonly getRepair: () => AutomationRepair | null;
	readonly now?: () => number;
}

export interface HealerAutomationApi {
	runAnalysis(): Promise<Result<AnalysisReport>>;
	getSuggestions(filter?: SuggestionsFilter): Result<readonly SuggestionView[]>;
	getMetrics(): Result<MetricsSnapshot, { readonly kind: 'not_run' } | { readonly kind: 'vault'; readonly message: string } | { readonly kind: 'not_found'; readonly path: string } | { readonly kind: 'parse'; readonly path: string; readonly issues: readonly string[] }>;
	executeBatch(
		items: readonly AutomationBatchItem[],
		token?: unknown,
	): Promise<Result<AutomationBatchResult, RepairError>>;
	undoBatch(batchId: string): Promise<Result<AutomationBatchReport, RepairError>>;
}

export function projectBatchReport(report: BatchReport): AutomationBatchReport {
	return report as AutomationBatchReport;
}

export function projectBatchResult(result: BatchResult): AutomationBatchResult {
	return {
		batchId: result.batchId,
		items: result.items,
		report: projectBatchReport(result.report),
	};
}

export function createAutomationApi(_deps: AutomationApiDeps): HealerAutomationApi {
	const pending = Promise.resolve<Result<never, { kind: 'vault'; message: string }>>({
		ok: false,
		error: { kind: 'vault', message: 'not implemented' },
	});
	return {
		runAnalysis: () => Promise.resolve({ ok: false, error: { kind: 'vault', message: 'not implemented' } }),
		getSuggestions: () => ({ ok: false, error: { kind: 'vault', message: 'not implemented' } }),
		getMetrics: () => ({ ok: false, error: { kind: 'not_run' } }),
		executeBatch: () =>
			Promise.resolve({ ok: false, error: { kind: 'vault', message: 'not implemented' } }),
		undoBatch: () =>
			Promise.resolve({ ok: false, error: { kind: 'vault', message: 'not implemented' } }),
	};
}
