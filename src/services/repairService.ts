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
import {
	composeBatch,
	DESTRUCTIVE_STEP_KINDS,
	evaluateBatchGate,
	isDestructiveSuggestionKind,
	normalizeBatchInput,
	projectBatchItems,
	type BatchItemInput,
	type BatchItemResult,
	type BatchResult,
	type PlannedBatchItem,
	type PreparedBatch,
} from '../core/repair/batch';
import type { Suggestion, SuggestionKind } from '../core/detection/types';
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
import type { LearningDirection, LearningPort } from '../core/repair/learning';
import type { NoteFacts } from '../model/noteFacts';
import type { TypedEdge } from '../model/graph';
import { toGraphError, type Result } from '../model/errors';
import type { ConfirmationToken } from '../ui/repairConfirmationModal';

/** Workspace event carrying the latest {@link BatchReport}. */
export const REPAIR_REPORT_EVENT = 'sgh:repair-report';

/** Workspace event carrying per-file batch progress; a batch is never silent. */
export const BATCH_PROGRESS_EVENT = 'sgh:batch-progress';

/** One progress observation for a batch: lifecycle phase plus the file, when one is involved. */
export interface BatchProgressDetail {
	readonly batchId: string;
	readonly planId: string;
	readonly phase: 'started' | 'written' | 'rolled-back' | 'finished';
	readonly path?: string;
	readonly state?: string;
}

/**
 * One planner-context snapshot: fresh note facts plus the communities and
 * degree centrality of the last detection run. The production supplier in
 * main.ts builds it per plan call (facts fresh via the metadata source;
 * communities/centrality as of the last report) and returns `undefined`
 * before the first detection run, which planners refuse typed - never a throw.
 */
export interface PlannerSnapshot {
	readonly notes: ReadonlyMap<string, NoteFacts>;
	readonly communities: ReadonlyMap<string, number>;
	readonly centrality: ReadonlyMap<string, number>;
}

/** Reads the tag-propagation settings at plan time (never cached by the service). */
export type TagPropagationSettingsSupplier = () => {
	readonly threshold: number;
	readonly exclusions: readonly string[];
};

/**
 * How a suggestion becomes a validated plan. The service injects the merged-edge
 * provider plus, when the optional suppliers below are wired, the planner
 * snapshot and the tag-settings supplier; the caller closes over its vault,
 * links and metadata. Absent suppliers preserve the edges-only call shape.
 */
export type RepairPlannerFn = (
	suggestion: Suggestion,
	deps: {
		readonly edges: (path: string) => readonly TypedEdge[];
		readonly snapshot?: PlannerSnapshot;
		readonly tagSettings?: TagPropagationSettingsSupplier;
	},
) => Promise<Result<RepairPlan, RepairError>>;

/**
 * A post-plan validator (Phase 10 attaches the AI ones): read-only - it
 * receives only sealed data (`suggestion`, `plan`), cannot write, and runs
 * after planning and before confirmation. Absent validators are a no-op.
 */
export interface RepairValidator {
	/** Kinds this validator applies to; undefined means every kind. */
	readonly kinds?: readonly SuggestionKind[];
	/**
	 * Per-validator budget in ms, raced fail-closed inside the shared runner
	 * (IN-05): a validator that has not answered within this budget rejects
	 * exactly like a throwing one. Absent falls back to the deps-level
	 * `validatorTimeoutMs`, then to {@link DEFAULT_VALIDATOR_TIMEOUT_MS}.
	 */
	readonly timeoutMs?: number;
	validate(
		suggestion: Suggestion,
		plan: RepairPlan,
	): Promise<{ ok: true } | { ok: false; reason: string }>;
}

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
	/**
	 * Production planner-context supplier: invoked fresh on every plan call
	 * (review and each batch item), never cached. `undefined` means no
	 * detection report exists yet; snapshot-dependent planners then refuse
	 * typed instead of throwing. Absent = today's edges-only behavior.
	 */
	readonly plannerSnapshot?: () => PlannerSnapshot | undefined;
	/**
	 * Tag-propagation settings supplier, forwarded to the planner so the
	 * threshold/exclusions are read at plan time from live settings.
	 * Absent = planner defaults apply, exactly as before this seam existed.
	 */
	readonly tagSettings?: TagPropagationSettingsSupplier;
	readonly files?: () => readonly string[];
	readonly now?: () => number;
	readonly log?: (message: string) => void;
	/** Per-kind batch gate threshold overrides; kinds absent here use the batch table default. */
	readonly batchThresholds?: Readonly<Partial<Record<SuggestionKind, number>>>;
	/**
	 * Optional post-plan validators (service-level seam; Phase 10 registers the
	 * AI tribunal/branch/tag validators here). Absent or empty = pass-through
	 * no-op, and production wiring ships zero validators in this phase.
	 */
	readonly plannerValidators?: readonly RepairValidator[];
	/**
	 * REP-12 adaptive learning: the live per-kind weights plus the feedback
	 * sink. Absent = no learning (gate runs unweighted, feedback is dropped);
	 * weights only ever reach the batch gate's effective confidence.
	 */
	readonly learning?: LearningPort;
	/**
	 * Deps-level validator budget in ms (IN-05): the fallback when a
	 * validator carries no `timeoutMs` of its own. Absent uses
	 * {@link DEFAULT_VALIDATOR_TIMEOUT_MS}. Every validator - single review
	 * and batch alike - runs inside this fail-closed bound, so a hung
	 * validator can never wedge review or a batch.
	 */
	readonly validatorTimeoutMs?: number;
}

/** The default per-validator budget when neither the validator nor the deps name one (IN-05). */
export const DEFAULT_VALIDATOR_TIMEOUT_MS = 15000;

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
	 * The deps handed to the planner for ONE plan call. The snapshot supplier
	 * runs here, per call, so facts are always current (no caching inside the
	 * service); the tag-settings supplier itself is forwarded so settings are
	 * read at plan time. Absent suppliers keep the exact edges-only shape.
	 */
	private plannerCallDeps(): {
		edges: (path: string) => readonly TypedEdge[];
		snapshot?: PlannerSnapshot;
		tagSettings?: TagPropagationSettingsSupplier;
	} {
		const snapshot = this.deps.plannerSnapshot?.();
		return {
			edges: this.deps.edges,
			...(snapshot === undefined ? {} : { snapshot }),
			...(this.deps.tagSettings === undefined ? {} : { tagSettings: this.deps.tagSettings }),
		};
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
		const planned = await this.deps.planner(suggestion, this.plannerCallDeps());
		if (!planned.ok) return planned;
		if (this.deps.files !== undefined) {
			const known = new Set(this.deps.files());
			// create-file steps target a note that must NOT exist yet, so they are
			// exempt from the vanished-note check (the executor re-checks absence
			// inside the queue before creating).
			const missing = planned.value.steps.find(
				(step) => step.kind !== 'create-file' && !known.has(step.file),
			);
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
		// Post-plan validators run after planning and before any confirmation;
		// a rejection is a typed error here, never a throw and never a write.
		const verdict = await this.runValidators(suggestion, planned.value);
		if (!verdict.ok) {
			return {
				ok: false,
				error: {
					kind: 'vault',
					message: `validator rejected ${suggestion.kind}: ${verdict.reason}`,
				},
			};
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
		const refusal = this.checkAndConsumeToken(plan, token, true);
		if (refusal !== null) return { ok: false, error: refusal };
		this.deps.log?.(`repair ${plan.batchId}: applying ${plan.steps.length} step(s)`);
		try {
			// The index settles before the plan is executed; the repair queue is the
			// only write lock, so no exclusive section is taken around the batch.
			await this.deps.index.whenIdle();
			const applied = await this.deps.executor.execute(plan);
			if (!applied.ok) {
				if ('report' in applied.error && applied.error.report !== undefined) {
					this.publish(applied.error.report);
				}
				return applied;
			}
			this.publish(applied.value);
			// REP-12: a successful apply is accepted feedback for the plan's kind.
			// Recorded after the write landed; a learning failure never un-applies it.
			await this.recordLearning(plan.reason.suggestionKind, 'accepted');
			return applied;
		} catch (cause) {
			// A vault rejection is a typed Result at this boundary, never a throw.
			return { ok: false, error: this.vaultError(cause) };
		}
	}

	/**
	 * Validates a confirmation token against a plan and consumes it on success:
	 * the token must be the modal's, must name this exact plan, and authorizes
	 * exactly one execution. Returns the typed refusal, or null when accepted.
	 */
	private checkAndConsumeToken(
		plan: RepairPlan,
		token: ConfirmationToken | undefined,
		required: boolean,
		repairNoun = 'a repair',
	): RepairError | null {
		if (token === undefined) {
			if (!required) return null;
			return {
				kind: 'confirmation_required',
				planId: plan.id,
				message: `${repairNoun} needs the confirmation token from the modal`,
			};
		}
		if (token?.confirmedByUser !== true) {
			return {
				kind: 'confirmation_required',
				planId: plan.id,
				message: `${repairNoun} needs the confirmation token from the modal`,
			};
		}
		// The token names the plan the user saw: it never authorizes another one.
		if (token.planId !== plan.id) {
			return {
				kind: 'confirmation_required',
				planId: plan.id,
				message: 'the confirmation token was minted for a different plan',
			};
		}
		if (this.consumedTokens.has(token)) {
			return {
				kind: 'confirmation_required',
				planId: plan.id,
				message: 'that confirmation token was already used; confirm the repair again',
			};
		}
		this.consumedTokens.add(token);
		return null;
	}

	/**
	 * Runs the kind-matching validators over one planned suggestion. A
	 * rejection - including a throwing validator - is a verdict, never an
	 * exception escaping this boundary. Each validator races its effective
	 * budget (its own `timeoutMs`, else the deps default, else
	 * {@link DEFAULT_VALIDATOR_TIMEOUT_MS}): a timeout is a fail-closed
	 * rejection in the same class as a throw, the budget timer is always
	 * cleared, and a late answer is discarded - so neither the single nor
	 * the batch path can wedge on a hung validator (IN-05).
	 */
	private async runValidators(
		suggestion: Suggestion,
		plan: RepairPlan,
	): Promise<{ ok: true } | { ok: false; reason: string }> {
		for (const validator of this.deps.plannerValidators ?? []) {
			if (validator.kinds !== undefined && !validator.kinds.includes(suggestion.kind)) {
				continue;
			}
			const effectiveMs =
				validator.timeoutMs ?? this.deps.validatorTimeoutMs ?? DEFAULT_VALIDATOR_TIMEOUT_MS;
			let timer: number | undefined;
			const timeout = new Promise<{ ok: false; reason: string }>((resolve) => {
				timer = window.setTimeout(
					() => resolve({ ok: false, reason: `validator timeout after ${effectiveMs}ms` }),
					effectiveMs,
				);
			});
			try {
				const verdict = await Promise.race([validator.validate(suggestion, plan), timeout]);
				if (!verdict.ok) return verdict;
			} catch (cause) {
				const message = cause instanceof Error ? cause.message : String(cause);
				return { ok: false, reason: `validator threw: ${message}` };
			} finally {
				if (timer !== undefined) window.clearTimeout(timer);
			}
		}
		return { ok: true };
	}

	/** The typed planner error as an item reason: kind first, message when present. */
	private plannerErrorReason(error: RepairError): string {
		const message = 'message' in error ? error.message : undefined;
		const detail =
			error.kind === 'unknown_suggestion'
				? `unknown_suggestion (${error.suggestionKind})`
				: error.kind;
		return `planner-error: ${detail}${message !== undefined && message.length > 0 ? `: ${message}` : ''}`;
	}

	/**
	 * Composes one batch with ZERO writes: gates every item first (below the
	 * confidence/category gate -> skipped with its numbers in the reason),
	 * plans the rest (a planner rejection -> that item skipped with the typed
	 * reason, never a batch abort), then folds the survivors into ONE plan
	 * with one batchId. The returned `plan.id` is mintable into a confirmation
	 * token by the caller before anything executes.
	 */
	async prepareBatch(
		inputs: readonly (BatchItemInput | Suggestion)[],
	): Promise<PreparedBatch> {
		// REP-12: read the live weights once per preparation; the gate applies
		// them after max(finding, merged-edge), never inside a detector.
		const learnedWeights = this.deps.learning?.weights();
		const results: (BatchItemResult | undefined)[] = inputs.map(() => undefined);
		const planned: PlannedBatchItem[] = [];
		const plannedIndexes: number[] = [];
		for (const [index, raw] of inputs.entries()) {
			const input = normalizeBatchInput(raw);
			const suggestion: Suggestion = input.suggestion;
			const gate = evaluateBatchGate(input, {
				edges: this.deps.edges,
				...(this.deps.batchThresholds === undefined
					? {}
					: { thresholds: this.deps.batchThresholds }),
				...(learnedWeights === undefined ? {} : { learnedWeights }),
			});
			if (!gate.eligible) {
				results[index] = {
					suggestion,
					state: 'skipped',
					reason: gate.reason ?? gate.explanation,
					files: [],
				};
				continue;
			}
			const plannedResult = await this.deps.planner(suggestion, this.plannerCallDeps());
			if (!plannedResult.ok) {
				results[index] = {
					suggestion,
					state: 'skipped',
					reason: this.plannerErrorReason(plannedResult.error),
					files: [],
				};
				continue;
			}
			const plan = plannedResult.value;
			if (plan.steps.length === 0) {
				const interpretation = plan.reason.interpretation ?? 'empty plan';
				results[index] = {
					suggestion,
					state: 'skipped',
					reason: `planner produced no steps (${interpretation})`,
					files: [],
				};
				continue;
			}
			if (this.deps.files !== undefined) {
				const known = new Set(this.deps.files());
				// create-file targets must not exist yet (see review()).
				const missing = plan.steps.find(
					(step) => step.kind !== 'create-file' && !known.has(step.file),
				);
				if (missing !== undefined) {
					results[index] = {
						suggestion,
						state: 'skipped',
						reason: `not-found: the plan targets ${missing.file}, which is no longer in the vault`,
						files: [],
					};
					continue;
				}
			}
			const verdict = await this.runValidators(suggestion, plan);
			if (!verdict.ok) {
				results[index] = {
					suggestion,
					state: 'skipped',
					reason: `validator-rejected: ${verdict.reason}`,
					files: [],
				};
				continue;
			}
			planned.push({ suggestion, plan });
			plannedIndexes.push(index);
		}
		const composed = composeBatch(planned);
		plannedIndexes.forEach((inputIndex, plannedIndex) => {
			results[inputIndex] = composed.items[plannedIndex];
		});
		return {
			plan: composed.plan,
			items: results.map((item) => item as BatchItemResult),
			requiresConfirmation: composed.requiresConfirmation,
		};
	}

	/**
	 * Executes one prepared batch through exactly one `executor.execute` call
	 * on the composed plan - never a loop of single applies. A supplied token
	 * is validated against `prepared.plan.id`; when the batch is
	 * destructive-classified a token is required. Per-file progress is
	 * published as it is verified, the final report goes out on the existing
	 * repair-report event, and item states are projected from that report.
	 */
	async executeBatch(
		prepared: PreparedBatch,
		token?: ConfirmationToken,
	): Promise<Result<BatchResult, RepairError>> {
		const plan = prepared.plan;
		if (plan.steps.length === 0) {
			return { ok: false, error: { kind: 'vault', message: 'empty batch: no steps to execute' } };
		}
		// The token requirement is recomputed from the plan itself (flag,
		// reason, destructive steps/kind) - never trusted from the caller.
		// The composed 'batch' sentinel kind is exempt from the kind check:
		// composeBatch already folds constituent destructiveness into
		// reason.destructive.
		const requiresConfirmation =
			prepared.requiresConfirmation ||
			plan.reason.destructive === true ||
			plan.reason.interpretation === 'replace-direct' ||
			plan.steps.some((step) => DESTRUCTIVE_STEP_KINDS.includes(step.kind)) ||
			(plan.reason.suggestionKind !== 'batch' &&
				isDestructiveSuggestionKind(plan.reason.suggestionKind));
		const refusal = this.checkAndConsumeToken(plan, token, requiresConfirmation, 'a batch');
		if (refusal !== null) return { ok: false, error: refusal };
		this.deps.log?.(
			`repair ${plan.batchId}: batch ${prepared.items.length} item(s), ${plan.steps.length} step(s)`,
		);
		this.publishProgress({ batchId: plan.batchId, planId: plan.id, phase: 'started' });
		try {
			await this.deps.index.whenIdle();
			const executed = await this.deps.executor.execute(plan, {
				onFileWritten: (path) =>
					this.publishProgress({ batchId: plan.batchId, planId: plan.id, phase: 'written', path }),
				onFileRolledBack: (path) =>
					this.publishProgress({
						batchId: plan.batchId,
						planId: plan.id,
						phase: 'rolled-back',
						path,
					}),
			});
			const errorReport =
				!executed.ok && 'report' in executed.error ? executed.error.report : undefined;
			const outcomeState = executed.ok
				? executed.value.state
				: errorReport !== undefined
					? errorReport.state
					: executed.error.kind;
			this.publishProgress({
				batchId: plan.batchId,
				planId: plan.id,
				phase: 'finished',
				state: outcomeState,
			});
			if (!executed.ok) {
				if (errorReport !== undefined) {
					// The batch ran and its outcome is data: rolled-back/partial
					// reports project to per-item states instead of a bare error.
					this.publish(errorReport);
					const items = projectBatchItems(prepared.items, errorReport);
					await this.recordAppliedItems(items);
					return {
						ok: true,
						value: {
							batchId: plan.batchId,
							planId: plan.id,
							items,
							report: errorReport,
						},
					};
				}
				return executed;
			}
			this.publish(executed.value);
			const items = projectBatchItems(prepared.items, executed.value);
			// REP-12: each applied item is accepted feedback for its kind, once.
			await this.recordAppliedItems(items);
			return {
				ok: true,
				value: {
					batchId: plan.batchId,
					planId: plan.id,
					items,
					report: executed.value,
				},
			};
		} catch (cause) {
			return { ok: false, error: this.vaultError(cause) };
		}
	}

	/** The locked automation alias for {@link undo}: atomic restore or refuse-all. */
	async undoBatch(batchId: string): Promise<Result<BatchReport, RepairError>> {
		return this.undo(batchId);
	}

	/** Undoes one applied batch through the executor's queue; a second undo explains itself. */
	async undo(batchId: string): Promise<Result<UndoReport, RepairError>> {
		try {
			const undone = await this.deps.executor.undo(batchId);
			if (undone.ok) this.publish(undone.value);
			// A journal failure still carries the true vault outcome: publish it too.
			else if ('report' in undone.error && undone.error.report !== undefined) {
				this.publish(undone.error.report);
			}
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
	async ignorePair(
		a: string,
		b: string,
		kind?: SuggestionKind,
	): Promise<Result<void, IgnorePairFailure>> {
		const normalized = normalizePair(a, b);
		if (!normalized.ok) return { ok: false, error: normalized.error };
		try {
			await this.deps.ignore.add(a, b);
		} catch (cause) {
			return { ok: false, error: this.vaultError(cause) };
		}
		// REP-12: ignoring a suggestion is ignored feedback for its kind. The
		// kind is additive (existing pair-only callers record nothing), and a
		// learning failure never un-ignores the pair.
		if (kind !== undefined) await this.recordLearning(kind, 'ignored');
		return { ok: true, value: undefined };
	}

	/**
	 * Records one REP-12 feedback outcome through the learning port. Absent
	 * port = dropped. A failing store is logged, never propagated: the repair
	 * or ignore it describes has already landed, and learning is advisory.
	 * Plan reasons carry the kind as data; the port's canonicalizer drops any
	 * kind it does not know.
	 */
	private async recordLearning(kind: string, direction: LearningDirection): Promise<void> {
		if (this.deps.learning === undefined) return;
		try {
			await this.deps.learning.record(kind as SuggestionKind, direction);
		} catch (cause) {
			const message = cause instanceof Error ? cause.message : String(cause);
			this.deps.log?.(`learning ${direction} feedback for ${kind} was not recorded: ${message}`);
		}
	}

	/** REP-12: accepted feedback once per applied batch item, in item order. */
	private async recordAppliedItems(items: readonly BatchItemResult[]): Promise<void> {
		for (const item of items) {
			if (item.state === 'applied') {
				await this.recordLearning(item.suggestion.kind, 'accepted');
			}
		}
	}

	/**
	 * The settings reset's audit sink (W-03-1): appends one session-history
	 * line for a learned-weights reset. It is deliberately not a memento
	 * batch - no vault files were touched, so there is no journal record
	 * behind it (`history()` simply finds none). The pinned shape: the
	 * synthetic `learning-reset` batch id and reason kind, no files, and the
	 * message carries the human explanation.
	 */
	noteLearningReset(at: number): void {
		this.deps.history.record({
			batchId: 'learning-reset',
			state: 'applied',
			at,
			reason: { suggestionKind: 'learning-reset' },
			files: [],
			message: 'Learned suggestion weights reset',
		});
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

	/** Publishes one per-file progress observation app-wide. */
	private publishProgress(detail: BatchProgressDetail): void {
		this.dispatchEvent(new CustomEvent(BATCH_PROGRESS_EVENT, { detail }));
	}

	/** Publishes one batch report app-wide; the detail is the same report the caller gets. */
	private publish(report: BatchReport): void {
		this.dispatchEvent(new CustomEvent(REPAIR_REPORT_EVENT, { detail: report }));
	}
}
