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
import { normalizePair, type IgnoreError } from '../core/repair/ignore';
import type {
	BatchReport,
	HistoryEntry,
	HistoryPort,
	MementoBatch,
	MementoPort,
	MementoState,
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

/** Session-only history entries kept before the oldest are dropped. */
const SESSION_HISTORY_LIMIT = 100;

/**
 * The journal used when persistence is off or its database could not open: the
 * same port, a Map instead of IndexedDB. Undo still works for this session, but
 * nothing survives a reload - the caller's Notice says exactly that.
 */
export class InMemoryMemento implements MementoPort {
	private readonly batches = new Map<string, MementoBatch>();

	async prepare(batch: MementoBatch): Promise<void> {
		this.batches.set(batch.batchId, { ...batch, files: [...batch.files] });
	}

	async markApplied(batchId: string): Promise<void> {
		this.transition(batchId, 'applied');
	}

	async markUndone(batchId: string): Promise<void> {
		this.transition(batchId, 'undone');
	}

	async markRolledBack(batchId: string, report: BatchReport): Promise<void> {
		this.transition(batchId, 'rolled-back', report.message);
	}

	async markPartial(batchId: string, report: BatchReport): Promise<void> {
		this.transition(batchId, 'partial', report.message);
	}

	async scanPrepared(): Promise<readonly MementoBatch[]> {
		return [...this.batches.values()].filter((batch) => batch.state === 'prepared');
	}

	async load(batchId: string): Promise<MementoBatch | null> {
		return this.batches.get(batchId) ?? null;
	}

	/** A record that is no longer held is a no-op: the vault write already happened. */
	private transition(batchId: string, state: MementoState, lastError?: string): void {
		const batch = this.batches.get(batchId);
		if (batch === undefined) return;
		this.batches.set(batchId, {
			...batch,
			state,
			lastAccessedAt: Date.now(),
			...(lastError === undefined ? {} : { lastError }),
		});
	}
}

/** Session history for the history surface; the journal is the durable half. */
export class SessionHistory implements HistoryPort {
	private readonly entries: HistoryEntry[] = [];

	record(entry: HistoryEntry): void {
		this.entries.push(entry);
		if (this.entries.length > SESSION_HISTORY_LIMIT) this.entries.shift();
	}

	list(): readonly HistoryEntry[] {
		return this.entries;
	}
}

/**
 * Orchestrates the repair write path without ever writing itself:
 * - `review` turns a suggestion into a validated plan preview (zero writes);
 * - `apply` requires the modal's token, waits for the index to idle once and
 *   delegates the whole batch to the executor's queue;
 * - `undo`, `recover`, `ignorePair` and `history` expose the rest of the loop.
 */
export class RepairService extends EventTarget {
	/** Tokens already accepted: one token authorizes exactly one apply. */
	private readonly consumedTokens = new WeakSet<ConfirmationToken>();

	constructor(private readonly deps: RepairServiceDeps) {
		super();
	}

	private clock(): number {
		return this.deps.now?.() ?? Date.now();
	}

	/**
	 * A vault-flavoured RepairError from any thrown value. `toGraphError` always
	 * yields the vault variant at runtime; the union is narrowed so the message
	 * is read without a cast.
	 */
	private vaultError(cause: unknown): { kind: 'vault'; message: string } {
		const error = toGraphError(cause);
		if (error.kind === 'vault') return { kind: 'vault', message: error.message };
		return { kind: 'vault', message: `${error.kind}: ${error.path}` };
	}

	/**
	 * Validates one suggestion into a plan without writing anything. When the
	 * caller supplies the current file list, a plan that targets a vanished note
	 * is a typed `not_found` instead of a modal for a stale path (T-07-16).
	 */
	async review(suggestion: Suggestion): Promise<Result<RepairPlan, RepairError>> {
		const planned = await this.deps.planner(suggestion, { edges: this.deps.edges });
		if (!planned.ok) return planned;
		if (this.deps.files !== undefined) {
			const known = new Set(this.deps.files());
			const missing = planned.value.steps.find((step) => !known.has(step.file));
			if (missing !== undefined) {
				return {
					ok: false,
					error: {
						kind: 'not_found',
						path: missing.file,
						message: `the plan targets ${missing.file}, which is no longer in the vault`,
					},
				};
			}
		}
		return planned;
	}

	/**
	 * Applies one plan only with the confirmation token the modal produces. The
	 * token is checked before the index or the queue is touched, so a bypass
	 * performs no write at all (T-07-14); the index idles once and is never held
	 * exclusively across the executor call.
	 */
	async apply(
		plan: RepairPlan,
		token: ConfirmationToken,
	): Promise<Result<BatchReport, RepairError>> {
		if (token?.confirmedByUser !== true) {
			return {
				ok: false,
				error: {
					kind: 'confirmation_required',
					planId: plan.id,
					message: 'a repair needs the confirmation token from the modal',
				},
			};
		}
		// The token names the plan the user saw: it never authorizes another one.
		if (token.planId !== plan.id) {
			return {
				ok: false,
				error: {
					kind: 'confirmation_required',
					planId: plan.id,
					message: 'the confirmation token was minted for a different plan',
				},
			};
		}
		if (this.consumedTokens.has(token)) {
			return {
				ok: false,
				error: {
					kind: 'confirmation_required',
					planId: plan.id,
					message: 'that confirmation token was already used; confirm the repair again',
				},
			};
		}
		this.consumedTokens.add(token);
		this.deps.log?.(`repair ${plan.batchId}: applying ${plan.steps.length} step(s)`);
		try {
			// The index settles before the plan is executed; the repair queue is the
			// only write lock, so no exclusive section is taken around the batch.
			await this.deps.index.whenIdle();
			const applied = await this.deps.executor.execute(plan);
			if (!applied.ok) {
				if ('report' in applied.error) this.publish(applied.error.report);
				return applied;
			}
			this.publish(applied.value);
			return applied;
		} catch (cause) {
			// A vault rejection is a typed Result at this boundary, never a throw.
			return { ok: false, error: this.vaultError(cause) };
		}
	}

	/** Undoes one applied batch through the executor's queue; a second undo explains itself. */
	async undo(batchId: string): Promise<Result<UndoReport, RepairError>> {
		try {
			const undone = await this.deps.executor.undo(batchId);
			if (undone.ok) this.publish(undone.value);
			// A journal failure still carries the true vault outcome: publish it too.
			else if ('report' in undone.error) this.publish(undone.error.report);
			return undone;
		} catch (cause) {
			return { ok: false, error: this.vaultError(cause) };
		}
	}

	/**
	 * Persists one ignored pair through the injected store. The pair is
	 * canonicalized first, so a self pair or empty path is a typed rejection and
	 * the store is never touched.
	 */
	async ignorePair(a: string, b: string): Promise<Result<void, IgnorePairFailure>> {
		const normalized = normalizePair(a, b);
		if (!normalized.ok) return { ok: false, error: normalized.error };
		try {
			await this.deps.ignore.add(a, b);
			return { ok: true, value: undefined };
		} catch (cause) {
			return { ok: false, error: this.vaultError(cause) };
		}
	}

	/** Whether the pair was permanently ignored (canonical undirected match). */
	isIgnoredPair(a: string, b: string): boolean {
		return this.deps.ignore.has(a, b);
	}

	/**
	 * The history surface as data for the later dashboard: this session's
	 * entries plus the persisted journal record behind each one. A batch whose
	 * record was evicted is simply absent from `persisted`.
	 */
	async history(): Promise<RepairHistory> {
		const session = this.deps.history.list();
		const persisted: MementoBatch[] = [];
		const seen = new Set<string>();
		for (const entry of session) {
			if (seen.has(entry.batchId)) continue;
			seen.add(entry.batchId);
			const batch = await this.deps.memento.load(entry.batchId);
			if (batch !== null) persisted.push(batch);
		}
		return { at: this.clock(), session, persisted };
	}

	/**
	 * Classifies every batch a crash left `prepared` through the executor. A
	 * mixed or conflicted batch is published so the caller can surface it - the
	 * service never silently marks one applied.
	 */
	async recover(): Promise<Result<readonly BatchReport[], RepairError>> {
		try {
			const recovered = await this.deps.executor.recover();
			if (!recovered.ok) return recovered;
			for (const report of recovered.value) {
				if (
					report.state === 'partial' ||
					report.files.some((file) => file.outcome === 'conflict')
				) {
					this.publish(report);
				}
			}
			return recovered;
		} catch (cause) {
			return { ok: false, error: this.vaultError(cause) };
		}
	}

	/** Publishes one batch report app-wide; the detail is the same report the caller gets. */
	private publish(report: BatchReport): void {
		this.dispatchEvent(new CustomEvent(REPAIR_REPORT_EVENT, { detail: report }));
	}
}
