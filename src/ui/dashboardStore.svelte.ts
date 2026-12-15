/**
 * The dashboard store: subscribes to the detection service's report event and
 * holds the latest report for the components. The findings array lives in a
 * `$state.raw` field - reassignment only, never deeply proxied or copied - so
 * a 10k-finding report reaches components as the same array identity and only
 * derived slices are handed down (the one-way store contract, VIW-01).
 */
import type { DetectionReport, Finding, HealthReport } from '../core/detection/types';
import { DETECTION_REPORT_EVENT } from '../services/detectionService';

/** Everything the store needs; both collaborators are injected so tests drive a fake target. */
export interface DashboardStoreDeps {
	/** Event target publishing `sgh:detection-report` (the DetectionService). */
	reports: EventTarget;
	/** Pulls the most recent report so a late-opened view is seeded, not blank. */
	getLastReport: () => DetectionReport | null;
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
	/** Bumped once per applied report; lets tests count live subscriptions. */
	version = $state(0);

	private disposed = false;

	private readonly onReport = (event: Event): void => {
		const detail = (event as CustomEvent<DetectionReport>).detail;
		if (detail === undefined || detail === null) return;
		this.applyReport(detail);
	};

	constructor(private readonly deps: DashboardStoreDeps) {
		deps.reports.addEventListener(DETECTION_REPORT_EVENT, this.onReport);
		const seed = deps.getLastReport();
		if (seed !== null) this.applyReport(seed);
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
	}
}
