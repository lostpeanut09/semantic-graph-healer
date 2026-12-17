/**
 * The dashboard store: subscribes to the detection service's report event and
 * holds the latest report for the components. The findings array lives in a
 * `$state.raw` field - reassignment only, never deeply proxied or copied - so
 * a 10k-finding report reaches components as the same array identity and only
 * derived slices are handed down (the one-way store contract, VIW-01).
 *
 * Filter state is session-only (never persisted): a fresh store starts at
 * `DEFAULT_DASHBOARD_FILTERS`, and `resetFilters` restores them. The derived
 * filtered slice is memoized on (findings identity, version, and the current
 * filter values), and every filter mutation also bumps the version counter,
 * so no stale slice can survive a property-by-property filter change.
 */
import type { MocSuggestion } from '../core/analysis/moc';
import type { AnalysisReport } from '../core/analysis/types';
import type {
	DetectionReport,
	Finding,
	HealthReport,
	SuggestionKind,
} from '../core/detection/types';
import type { BatchItemInput } from '../core/repair/batch';
import { normalizePairTuple } from '../core/repair/ignore';
import type { BatchReport } from '../core/repair/repairPlan';
import { ANALYSIS_REPORT_EVENT, DETECTION_REPORT_EVENT } from '../services/detectionService';
import {
	BATCH_PROGRESS_EVENT,
	REPAIR_REPORT_EVENT,
	type BatchProgressDetail,
} from '../services/repairService';
import {
	applyFilters,
	DEFAULT_DASHBOARD_FILTERS,
	type DashboardFilters,
} from './filters';

/** Everything the store needs; both collaborators are injected so tests drive a fake target. */
export interface DashboardStoreDeps {
	/** Event target publishing `sgh:detection-report` (the DetectionService). */
	reports: EventTarget;
	/** Pulls the most recent report so a late-opened view is seeded, not blank. */
	getLastReport: () => DetectionReport | null;
	/** Pulls the most recent analysis report; omitted stores start with none. */
	getLastAnalysisReport?: () => AnalysisReport | null;
	/**
	 * Event target publishing `sgh:repair-report` / `sgh:batch-progress`
	 * (the RepairService). Defaults to `reports` when omitted.
	 */
	repairReports?: EventTarget;
	/**
	 * Read-only ignore matcher for one note pair. Injected by the plugin wiring
	 * (the audited `RepairService.isIgnoredPair`, or the canonical settings scan
	 * before the pipeline exists); omitted stores project every finding.
	 */
	isIgnored?: (a: string, b: string) => boolean;
}

/**
 * Repair-bus event: the persisted ignore list changed (an ignore write, a
 * synced settings re-read). Stores drop their memo and bump the version so the
 * projection recomputes against the matcher without a detection rerun.
 */
export const IGNORE_LIST_CHANGED_EVENT = 'sgh:ignore-list-changed';

/** The memo key for the derived slice: raw identity, version, and filter values. */
interface FilterMemo {
	readonly findings: readonly Finding[];
	readonly version: number;
	readonly query: string;
	readonly kind: DashboardFilters['kind'];
	readonly minConfidence: number;
	readonly result: readonly Finding[];
}

/**
 * One shared frozen empty list: with no analysis report the MOC getter returns
 * this exact identity on every access, so components never see a fresh array.
 */
const EMPTY_MOC_SUGGESTIONS: readonly MocSuggestion[] = Object.freeze([]);

/**
 * One store per dashboard leaf, owned by the view and disposed on close -
 * never a module-global singleton (two leaves must not share subscriptions).
 */
export class DashboardStore {
	/** Raw findings of the last report: reassigned per report, never mutated or proxied. */
	findings = $state.raw<readonly Finding[]>([]);
	/** Health axes of the last report. */
	health = $state.raw<HealthReport | null>(null);
	/** The last full report, kept for consumers that need more than findings/health. */
	report = $state.raw<DetectionReport | null>(null);
	/** The last analysis report, by reference; the analysis views derive from it. */
	analysisReport = $state.raw<AnalysisReport | null>(null);
	/**
	 * Bumped once per applied report (detection or analysis), per filter mutation
	 * and per ignore-list change; it is the memo's invalidation counter, so every
	 * derived slice recomputes when a source behind it changed.
	 */
	version = $state(0);
	/** Session-only filter state (never persisted); reassigned per mutation. */
	filters: DashboardFilters = $state({ ...DEFAULT_DASHBOARD_FILTERS });
	/** Selected finding ids: reassigned per toggle, never mutated in place. */
	selectedIds: ReadonlySet<string> = $state.raw(new Set<string>());
	/** The last batch report from the repair service, when one has run. */
	lastRepairReport = $state.raw<BatchReport | null>(null);
	/** The latest per-file batch progress observation. */
	batchProgress = $state.raw<BatchProgressDetail | null>(null);

	private disposed = false;
	private memo: FilterMemo | null = null;
	private readonly repairTarget: EventTarget;

	private readonly onReport = (event: Event): void => {
		const detail = (event as CustomEvent<DetectionReport>).detail;
		if (detail === undefined || detail === null) return;
		this.applyReport(detail);
	};

	private readonly onAnalysis = (event: Event): void => {
		const detail = (event as CustomEvent<AnalysisReport>).detail;
		if (detail === undefined || detail === null) return;
		this.applyAnalysisReport(detail);
	};

	private readonly onRepairReport = (event: Event): void => {
		const detail = (event as CustomEvent<BatchReport>).detail;
		if (detail === undefined || detail === null) return;
		this.lastRepairReport = detail;
	};

	private readonly onBatchProgress = (event: Event): void => {
		const detail = (event as CustomEvent<BatchProgressDetail>).detail;
		if (detail === undefined || detail === null) return;
		this.batchProgress = detail;
	};

	/** The ignore list changed behind the matcher: the memo is stale, never the raw findings. */
	private readonly onIgnoreListChanged = (): void => {
		this.memo = null;
		this.version += 1;
	};

	constructor(private readonly deps: DashboardStoreDeps) {
		this.repairTarget = deps.repairReports ?? deps.reports;
		deps.reports.addEventListener(DETECTION_REPORT_EVENT, this.onReport);
		deps.reports.addEventListener(ANALYSIS_REPORT_EVENT, this.onAnalysis);
		this.repairTarget.addEventListener(REPAIR_REPORT_EVENT, this.onRepairReport);
		this.repairTarget.addEventListener(BATCH_PROGRESS_EVENT, this.onBatchProgress);
		this.repairTarget.addEventListener(IGNORE_LIST_CHANGED_EVENT, this.onIgnoreListChanged);
		const seed = deps.getLastReport();
		if (seed !== null) this.applyReport(seed);
		const analysisSeed = deps.getLastAnalysisReport?.() ?? null;
		if (analysisSeed !== null) this.applyAnalysisReport(analysisSeed);
	}

	/**
	 * The derived filtered slice components render: computed by `applyFilters`
	 * over the raw findings and memoized until the raw identity, the version,
	 * or any filter value changes. The raw array is never handed out proxied.
	 */
	get filteredFindings(): readonly Finding[] {
		const { query, kind, minConfidence } = this.filters;
		const memo = this.memo;
		if (
			memo !== null &&
			memo.findings === this.findings &&
			memo.version === this.version &&
			memo.query === query &&
			memo.kind === kind &&
			memo.minConfidence === minConfidence
		) {
			return memo.result;
		}
		const filtered = applyFilters(this.findings, this.filters);
		const matcher = this.deps.isIgnored;
		const result = matcher === undefined ? filtered : excludeIgnoredFindings(filtered, matcher);
		this.memo = {
			findings: this.findings,
			version: this.version,
			query,
			kind,
			minConfidence,
			result,
		};
		return result;
	}

	/**
	 * The last analysis report's MOC suggestions by reference, or the shared
	 * frozen empty list - never a fresh array per access.
	 */
	get mocSuggestions(): readonly MocSuggestion[] {
		return this.analysisReport?.mocSuggestions ?? EMPTY_MOC_SUGGESTIONS;
	}

	/** Applies a partial filter change by reassigning a fresh filters object and bumping the version. */
	setFilters(partial: Partial<DashboardFilters>): void {
		this.filters = { ...this.filters, ...partial };
		this.version += 1;
	}

	/** Restores the default filters and bumps the version so derived slices recompute. */
	resetFilters(): void {
		this.filters = { ...DEFAULT_DASHBOARD_FILTERS };
		this.version += 1;
	}

	/** Adds or removes one finding id from the selection by reassigning a new set. */
	toggleSelection(id: string): void {
		const next = new Set(this.selectedIds);
		if (next.has(id)) {
			next.delete(id);
		} else {
			next.add(id);
		}
		this.selectedIds = next;
	}

	/** Reassignment-only ingest: the report's own findings array, by reference. */
	private applyReport(report: DetectionReport): void {
		this.report = report;
		this.findings = report.findings;
		this.health = report.health;
		this.version += 1;
	}

	/** Reassignment-only ingest of an analysis report: kept by reference, never cloned. */
	private applyAnalysisReport(report: AnalysisReport): void {
		this.analysisReport = report;
		this.version += 1;
	}

	/**
	 * Unsubscribes every listener it registered (two event targets, five
	 * listeners). Idempotent and terminal, like the refresh scheduler.
	 */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.deps.reports.removeEventListener(DETECTION_REPORT_EVENT, this.onReport);
		this.deps.reports.removeEventListener(ANALYSIS_REPORT_EVENT, this.onAnalysis);
		this.repairTarget.removeEventListener(REPAIR_REPORT_EVENT, this.onRepairReport);
		this.repairTarget.removeEventListener(BATCH_PROGRESS_EVENT, this.onBatchProgress);
		this.repairTarget.removeEventListener(IGNORE_LIST_CHANGED_EVENT, this.onIgnoreListChanged);
	}
}

/**
 * Maps a report to Apply All batch inputs. An empty selection keeps today's
 * all-eligible behavior (every supported-kind finding). A non-empty selection
 * scopes the batch to exactly the selected report findings - unsupported
 * kinds included, so `prepareBatch` itself reports them skipped with their
 * typed reason instead of them vanishing. Selected ids absent from the
 * report are ignored without throwing.
 */
export function scopeApplyAllInputs(
	report: DetectionReport,
	selectedIds: readonly string[],
	supportedKinds: ReadonlySet<SuggestionKind>,
): BatchItemInput[] {
	if (selectedIds.length === 0) {
		return report.findings
			.filter((finding) => supportedKinds.has(finding.suggestion.kind))
			.map((finding) => ({ suggestion: finding.suggestion, finding }));
	}
	const selected = new Set(selectedIds);
	return report.findings
		.filter((finding) => selected.has(finding.id))
		.map((finding) => ({ suggestion: finding.suggestion, finding }));
}

/** Why a finding cannot be ignored: too few notes, a self-pair, or an empty path. */
export type IgnoreSkipReason = 'fewer-than-two-notes' | 'self-pair' | 'empty-path';

/** The derivation outcome: the canonical pair to ignore, or a typed skip reason. */
export type IgnorePairDerivation =
	| { readonly skipped: false; readonly pair: readonly [string, string] }
	| { readonly skipped: true; readonly reason: IgnoreSkipReason };

/**
 * Derives the ignore pair for one finding from its first two notes through
 * `normalizePairTuple` (code-unit canonicalized, kept as a tuple so a path
 * containing the `a|b` separator can never be mis-split). Never throws:
 * every failure is a typed skip reason the caller surfaces with zero writes.
 */
export function ignorePairForFinding(finding: Finding): IgnorePairDerivation {
	const [first, second] = finding.notes;
	if (first === undefined || second === undefined) {
		return { skipped: true, reason: 'fewer-than-two-notes' };
	}
	const normalized = normalizePairTuple(first, second);
	if (!normalized.ok) {
		return {
			skipped: true,
			reason: normalized.error.kind === 'self_pair' ? 'self-pair' : 'empty-path',
		};
	}
	return { skipped: false, pair: normalized.value };
}

/**
 * Drops findings whose derived note pair the matcher accepts. The matcher is
 * read-only and the entries are never mutated: a malformed or unsorted ignore
 * list simply matches less, never throws (T-131-05). Returns the input array
 * unchanged - same identity - when nothing is excluded, so the dashboard only
 * ever pays for a copy when a pair is actually ignored.
 */
export function excludeIgnoredFindings(
	findings: readonly Finding[],
	isIgnored: (a: string, b: string) => boolean,
): readonly Finding[] {
	const kept = findings.filter((finding) => {
		const derivation = ignorePairForFinding(finding);
		return derivation.skipped || !isIgnored(derivation.pair[0], derivation.pair[1]);
	});
	return kept.length === findings.length ? findings : kept;
}
