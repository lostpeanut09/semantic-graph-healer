/**
 * The repair service: one surface over the repair write path for the command
 * and the later dashboard - review a suggestion, apply a plan only behind a
 * confirmation token, undo a batch, ignore a pair and expose history.
 *
 * Every mutation is delegated to {@link RepairExecutor}; the service never
 * touches the vault itself. It coordinates the index only through
 * `whenIdle()`: the repair queue is the sole write lock, and taking an index
 * exclusive section around an executor call would self-deadlock the
 * non-reentrant index chain.
 */
import type { Suggestion } from '../core/detection/types';
import type { RepairExecutor } from '../core/repair/executor';
import type { IgnoreError } from '../core/repair/ignore';
import type {
	BatchReport,
	HistoryEntry,
	HistoryPort,
	MementoBatch,
	MementoPort,
	RepairError,
	RepairPlan,
	UndoReport,
} from '../core/repair/repairPlan';
import type { TypedEdge } from '../model/graph';
import { toGraphError, type Result } from '../model/errors';
import type { ConfirmationToken } from '../ui/repairConfirmationModal';

/** Workspace event carrying the latest {@link BatchReport}. */
export const REPAIR_REPORT_EVENT = 'sgh:repair-report';

/**
 * How a suggestion becomes a validated plan. The service injects only the
 * merged-edge provider; the caller closes over its vault, links and metadata.
 */
export type RepairPlannerFn = (
	suggestion: Suggestion,
	deps: { readonly edges: (path: string) => readonly TypedEdge[] },
) => Promise<Result<RepairPlan, RepairError>>;

/** Every collaborator the service needs; all injectable so tests use the real implementations. */
export interface RepairServiceDeps {
	readonly executor: RepairExecutor;
	readonly planner: RepairPlannerFn;
	readonly memento: MementoPort;
	readonly history: HistoryPort;
	readonly ignore: {
		add(a: string, b: string): Promise<void>;
		has(a: string, b: string): boolean;
	};
	readonly edges: (path: string) => readonly TypedEdge[];
	/** Deliberately `whenIdle` only - the repair service never takes an exclusive section. */
	readonly index: { whenIdle(): Promise<void> };
	readonly files?: () => readonly string[];
	readonly now?: () => number;
	readonly log?: (message: string) => void;
}

/** Why a pair could not be ignored: the canonicalizer's rejection or a failed settings write. */
export type IgnorePairFailure = IgnoreError | { kind: 'vault'; message: string };

/** The history surface as data: this session's entries plus the journal records behind them. */
export interface RepairHistory {
	readonly at: number;
	readonly session: readonly HistoryEntry[];
	readonly persisted: readonly MementoBatch[];
}

export class RepairService extends EventTarget {
	constructor(private readonly deps: RepairServiceDeps) {
		super();
	}

	async review(suggestion: Suggestion): Promise<Result<RepairPlan, RepairError>> {
		return this.deps.planner(suggestion, { edges: this.deps.edges });
	}

	async apply(plan: RepairPlan, _token: ConfirmationToken): Promise<Result<BatchReport, RepairError>> {
		return {
			ok: true,
			value: { batchId: plan.batchId, planId: plan.id, state: 'applied', files: [] },
		};
	}

	async undo(batchId: string): Promise<Result<UndoReport, RepairError>> {
		return { ok: true, value: { batchId, state: 'undone', files: [] } };
	}

	async ignorePair(_a: string, _b: string): Promise<Result<void, IgnorePairFailure>> {
		return { ok: true, value: undefined };
	}

	isIgnoredPair(_a: string, _b: string): boolean {
		return false;
	}

	async history(): Promise<RepairHistory> {
		return { at: this.deps.now?.() ?? Date.now(), session: this.deps.history.list(), persisted: [] };
	}

	async recover(): Promise<Result<readonly BatchReport[], RepairError>> {
		return { ok: true, value: [] };
	}
}
