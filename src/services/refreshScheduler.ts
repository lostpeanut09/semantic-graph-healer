/**
 * Post-mutation refresh (REP-13): after any applied/partial batch or a
 * successful undo, ONE debounced (500 ms) coalesced tick re-runs detection -
 * `DetectionService.run()` (graph + semantic + gaps) then `analyze()`
 * (PageRank/communities/MOC suggestions). The tick is scheduled by the
 * `sgh:repair-report` event, which the repair service publishes only AFTER
 * the executor returns, so a refresh can never run inside the write queue or
 * per file (P8-7); coalescing bounds the storm on large vaults (T-08-11).
 *
 * The coalescing shape copies `VaultIndexService`: one 500 ms timer re-armed
 * per report, an in-flight flag, and a single pending rerun when a report
 * arrives mid-tick. A failed refresh logs a typed line and is swallowed - a
 * completed repair must never fail or roll back because its refresh did.
 */
import type { BatchReport } from '../core/repair/repairPlan';
import { toGraphError, type GraphError, type Result } from '../model/errors';
import { REPAIR_REPORT_EVENT } from './repairService';

/** Debounce window for the coalesced post-repair refresh, in milliseconds. */
const REFRESH_DEBOUNCE_MS = 500;

/** The detection route a tick drives: `run()` then `analyze()`, in order. */
export interface RefreshDetection {
	run(): Promise<Result<unknown>>;
	analyze(): Promise<Result<unknown>>;
}

/** Every collaborator the scheduler needs; timers are injectable for tests. */
export interface RefreshSchedulerDeps {
	/** The repair-report source (the `RepairService` EventTarget). */
	readonly reports: EventTarget;
	readonly detection: RefreshDetection;
	/** Failure sink for typed refresh-failure lines; absent = silent. */
	readonly log?: (message: string) => void;
	/** Debounce window override; defaults to the locked 500 ms class. */
	readonly debounceMs?: number;
	readonly setTimer?: (callback: () => void, ms: number) => number;
	readonly clearTimer?: (handle: number) => void;
}

/** Report states that changed the vault and therefore schedule a refresh. */
const REFRESH_STATES: readonly BatchReport['state'][] = ['applied', 'partial', 'undone'];

/** The typed detail of a GraphError for a log line: its message, path or issues. */
function describeGraphError(error: GraphError): string {
	switch (error.kind) {
		case 'vault':
			return error.message;
		case 'not_found':
			return error.path;
		case 'parse':
			return error.issues.join('; ');
	}
}

/**
 * Schedules coalesced post-repair refreshes off the repair-report event.
 * Terminal after {@link dispose}: the timer and any pending rerun are dropped
 * and later reports are inert, so unload never starts a detection pass.
 */
export class RefreshScheduler {
	private timer: number | null = null;
	private inFlight = false;
	private pending = false;
	private disposed = false;
	private readonly debounceMs: number;
	private readonly setTimer: (callback: () => void, ms: number) => number;
	private readonly clearTimer: (handle: number) => void;

	private readonly onReport = (event: Event): void => {
		const report = (event as CustomEvent<BatchReport>).detail;
		if (report === undefined || report === null) return;
		if (!REFRESH_STATES.includes(report.state)) return;
		this.requestRefresh();
	};

	constructor(private readonly deps: RefreshSchedulerDeps) {
		this.debounceMs = deps.debounceMs ?? REFRESH_DEBOUNCE_MS;
		this.setTimer = deps.setTimer ?? ((callback, ms) => window.setTimeout(callback, ms));
		this.clearTimer = deps.clearTimer ?? ((handle) => window.clearTimeout(handle));
		deps.reports.addEventListener(REPAIR_REPORT_EVENT, this.onReport);
	}

	/**
	 * Requests a refresh: mid-tick requests collapse into the single pending
	 * rerun; otherwise the debounce timer is (re)armed, so N rapid reports
	 * produce exactly one tick 500 ms after the last one.
	 */
	private requestRefresh(): void {
		if (this.disposed) return;
		if (this.inFlight) {
			this.pending = true;
			return;
		}
		this.armTimer();
	}

	private armTimer(): void {
		if (this.timer !== null) this.clearTimer(this.timer);
		this.timer = this.setTimer(() => {
			this.timer = null;
			void this.tick();
		}, this.debounceMs);
	}

	/**
	 * One refresh: `run()` then `analyze()`, each guarded on its own - a
	 * failure logs a typed line and never throws, so the repair that
	 * scheduled this tick is already history and cannot be failed by it. A
	 * report that arrived mid-tick queues exactly one debounced rerun.
	 */
	private async tick(): Promise<void> {
		this.inFlight = true;
		try {
			await this.step('run', () => this.deps.detection.run());
			if (!this.disposed) {
				await this.step('analyze', () => this.deps.detection.analyze());
			}
		} finally {
			this.inFlight = false;
			if (this.pending && !this.disposed) {
				this.pending = false;
				this.armTimer();
			}
		}
	}

	private async step(name: 'run' | 'analyze', work: () => Promise<Result<unknown>>): Promise<void> {
		try {
			const result = await work();
			if (!result.ok) {
				this.deps.log?.(
					`sgh:refresh ${name} failed (${result.error.kind}): ${describeGraphError(result.error)}`,
				);
			}
		} catch (cause) {
			const error = toGraphError(cause);
			this.deps.log?.(
				`sgh:refresh ${name} failed (${error.kind}): ${describeGraphError(error)}`,
			);
		}
	}

	/** Unsubscribes, clears the timer and drops pending work. Idempotent. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.pending = false;
		if (this.timer !== null) {
			this.clearTimer(this.timer);
			this.timer = null;
		}
		this.deps.reports.removeEventListener(REPAIR_REPORT_EVENT, this.onReport);
	}
}
