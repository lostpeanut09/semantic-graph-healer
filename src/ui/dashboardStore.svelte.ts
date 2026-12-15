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
import type { DetectionReport, Finding, HealthReport } from '../core/detection/types';
import type { BatchReport } from '../core/repair/repairPlan';
import { DETECTION_REPORT_EVENT } from '../services/detectionService';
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
	/**
	 * Event target publishing `sgh:repair-report` / `sgh:batch-progress`
	 * (the RepairService). Defaults to `reports` when omitted.
	 */
	repairReports?: EventTarget;
}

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
	/** Bumped once per applied report and per filter mutation; lets tests count live subscriptions. */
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

	constructor(private readonly deps: DashboardStoreDeps) {
		this.repairTarget = deps.repairReports ?? deps.reports;
		deps.reports.addEventListener(DETECTION_REPORT_EVENT, this.onReport);
		this.repairTarget.addEventListener(REPAIR_REPORT_EVENT, this.onRepairReport);
		this.repairTarget.addEventListener(BATCH_PROGRESS_EVENT, this.onBatchProgress);
		const seed = deps.getLastReport();
		if (seed !== null) this.applyReport(seed);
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
		const result = applyFilters(this.findings, this.filters);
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

	/** Unsubscribes from the reports target. Idempotent and terminal, like the refresh scheduler. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.deps.reports.removeEventListener(DETECTION_REPORT_EVENT, this.onReport);
		this.repairTarget.removeEventListener(REPAIR_REPORT_EVENT, this.onRepairReport);
		this.repairTarget.removeEventListener(BATCH_PROGRESS_EVENT, this.onBatchProgress);
	}
}
