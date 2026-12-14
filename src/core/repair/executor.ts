/**
 * The single repair write path: every vault mutation runs inside one SerialQueue,
 * each file is written through `vault.process` with an exact pre-state check, the
 * pre-image journal is durable before the first write, and a failed batch rolls
 * back in reverse order instead of leaving a partial repair labelled applied.
 *
 * Lock ownership: one writer queue; index coordination belongs to the service,
 * never inside a queued repair. The lock is advisory and in-process - external
 * writers are detected by the pre-state check, never locked out.
 */
import type { SerialQueue } from '../../infra/serialQueue';
import { err, type Result } from '../../model/errors';
import { recoverPreparedBatches } from './undo';
import {
	MEMENTO_SCHEMA_VERSION,
	appendManagedLink,
	managedLinkLine,
	mementoFileFor,
	type BatchReport,
	type FileReport,
	type HistoryPort,
	type MementoBatch,
	type MementoFile,
	type MementoPort,
	type MementoState,
	type RepairError,
	type RepairPlan,
	type RepairStep,
	type RepairVault,
	type UndoReport,
} from './repairPlan';

/** Thrown inside a `vault.process` callback: the file changed since it was read. */
class PreStateMismatch extends Error {
	constructor(readonly path: string) {
		super(`${path} changed since it was read`);
		this.name = 'PreStateMismatch';
	}
}

/** Thrown when a path vanished between steps: the TFile is re-fetched per step, never reused. */
class FileNotFound extends Error {
	constructor(readonly path: string) {
		super(`${path} no longer exists`);
		this.name = 'FileNotFound';
	}
}

/** Thrown inside a `vault.process` callback: the reason for the repair no longer holds. */
class SemanticConflict extends Error {
	constructor(
		readonly path: string,
		message: string,
	) {
		super(message);
		this.name = 'SemanticConflict';
	}
}

/**
 * Scopes the re-entrancy guard to the synchronous `vault.process` callback: a
 * repair started from inside that window would await the queue it already holds
 * and deadlock, so it is refused. A caller outside the window simply queues.
 */
export class WriteGuard {
	private depth = 0;

	get active(): boolean {
		return this.depth > 0;
	}

	run<T>(fn: () => T): T {
		this.depth += 1;
		try {
			return fn();
		} finally {
			this.depth -= 1;
		}
	}
}

/** Everything the executor needs; all collaborators are injected for testability. */
export interface RepairExecutorDeps {
	readonly queue: SerialQueue;
	readonly memento: MementoPort;
	readonly history: HistoryPort;
	readonly vault: RepairVault;
	readonly now?: () => number;
	readonly log?: (message: string) => void;
	/** Test seam: the exact guard the executor will check (one shared instance in production). */
	readonly guard?: WriteGuard;
}

/** A step that already wrote, with both images needed for a reverse rollback. */
interface WrittenStep {
	readonly path: string;
	readonly before: string;
	readonly after: string;
}

/** The executor: the only owner of the repair writer queue. */
export class RepairExecutor {
	private readonly inFlightPaths = new Set<string>();
	private readonly writeCallback: WriteGuard;

	constructor(private readonly deps: RepairExecutorDeps) {
		this.writeCallback = deps.guard ?? new WriteGuard();
	}

	/** True while a write callback or a batch write is in flight. */
	isBusy(): boolean {
		return this.writeCallback.active || this.inFlightPaths.size > 0;
	}

	/**
	 * Runs one plan as a journaled transaction. Returns the per-file report; a
	 * failed batch is rolled back (or reported partial) before it returns.
	 */
	async execute(plan: RepairPlan): Promise<Result<BatchReport, RepairError>> {
		if (this.writeCallback.active) {
			return err({
				kind: 'writer_busy',
				message: 'a repair write callback is running; a nested repair would deadlock the writer',
			});
		}
		return this.deps.queue.run(() => this.executeBatch(plan));
	}

	/**
	 * Undoes one applied batch. Enters the writer queue exactly once and delegates
	 * to {@link undoBatch}, which never enqueues.
	 */
	async undo(batchId: string): Promise<Result<UndoReport, RepairError>> {
		if (this.writeCallback.active) {
			return err({
				kind: 'writer_busy',
				message: 'a repair write callback is running; a nested undo would deadlock the writer',
			});
		}
		return this.deps.queue.run(() =>
			undoBatch(batchId, {
				memento: this.deps.memento,
				vault: this.deps.vault,
				history: this.deps.history,
				now: this.deps.now,
				log: this.deps.log,
				guard: this.writeCallback,
			}),
		);
	}

	/**
	 * Finishes or rolls back batches a crash left `prepared`. Enters the writer
	 * queue exactly once and delegates to {@link recoverPreparedBatches}, which
	 * never enqueues.
	 */
	async recover(): Promise<Result<readonly BatchReport[], RepairError>> {
		if (this.writeCallback.active) {
			return err({
				kind: 'writer_busy',
				message: 'a repair write callback is running; a nested recovery would deadlock the writer',
			});
		}
		return this.deps.queue.run(() =>
			recoverPreparedBatches({
				memento: this.deps.memento,
				vault: this.deps.vault,
				history: this.deps.history,
				now: this.deps.now,
				log: this.deps.log,
			}),
		);
	}

	private clock(): number {
		return this.deps.now?.() ?? Date.now();
	}

	private async executeBatch(plan: RepairPlan): Promise<Result<BatchReport, RepairError>> {
		const seen = new Set<string>();
		for (const step of plan.steps) {
			if (seen.has(step.file)) {
				throw new Error(`repair plan ${plan.id} targets ${step.file} more than once`);
			}
			seen.add(step.file);
		}

		// Read every pre-image first (never cachedRead) and journal the whole
		// prepared batch before the first write.
		const entries: { step: RepairStep; file: MementoFile }[] = [];
		try {
			for (const step of plan.steps) {
				const before = await this.deps.vault.read(step.file);
				entries.push({ step, file: mementoFileFor(step.file, before, afterForStep(step, before)) });
			}
		} catch (cause) {
			return err({ kind: 'vault', message: messageOf(cause) });
		}
		const at = this.clock();
		const batch: MementoBatch = {
			batchId: plan.batchId,
			schemaVersion: MEMENTO_SCHEMA_VERSION,
			createdAt: at,
			lastAccessedAt: at,
			state: 'prepared',
			reason: plan.reason,
			files: entries.map((entry) => entry.file),
		};
		try {
			await this.deps.memento.prepare(batch);
		} catch (cause) {
			return err({
				kind: 'vault',
				message: `memento could not be written before the repair: ${messageOf(cause)}`,
			});
		}

		const written: WrittenStep[] = [];
		for (const entry of entries) {
			try {
				// Re-fetched by path per step: a rename/delete mid-batch is detected here,
				// never masked by a stale TFile captured before the first write.
				if (this.deps.vault.getFile(entry.step.file) === null) {
					throw new FileNotFound(entry.step.file);
				}
				await this.writeVerified(
					entry.step.file,
					entry.file.before,
					entry.file.after,
					(data) => semanticCheckFails(entry.step, data),
				);
			} catch (cause) {
				return this.abortBatch(plan, batch.files, written, cause);
			}
			written.push({ path: entry.step.file, before: entry.file.before, after: entry.file.after });
		}

		// `applied` only after every file really equals its after-content.
		try {
			for (const entry of entries) {
				const current = await this.deps.vault.read(entry.file.path);
				if (current !== entry.file.after) throw new PreStateMismatch(entry.file.path);
			}
		} catch (cause) {
			return this.abortBatch(plan, batch.files, written, cause);
		}

		await this.deps.memento.markApplied(plan.batchId);
		const report: BatchReport = {
			batchId: plan.batchId,
			planId: plan.id,
			state: 'applied',
			files: entries.map((entry) => ({ path: entry.file.path, outcome: 'written' })),
		};
		this.record(plan, report);
		return { ok: true, value: report };
	}

	/**
	 * The only forward write shape: `vault.process` with an exact pre-state check,
	 * throwing before the write on mismatch - never returning unchanged data.
	 */
	private async writeVerified(
		path: string,
		expected: string,
		next: string,
		semanticCheckFails: (data: string) => boolean,
	): Promise<void> {
		if (this.inFlightPaths.has(path)) throw new Error(`repair already writes ${path}`);
		this.inFlightPaths.add(path);
		try {
			await writeGuarded(
				this.writeCallback,
				this.deps.vault,
				path,
				expected,
				next,
				semanticCheckFails,
			);
		} finally {
			this.inFlightPaths.delete(path);
		}
	}

	/** Reverse-chronological rollback from the journal; a refusal is reported, never hidden. */
	private async rollback(written: readonly WrittenStep[]): Promise<FileReport[]> {
		const reports: FileReport[] = [];
		for (const step of [...written].reverse()) {
			try {
				await this.writeVerified(step.path, step.after, step.before, () => false);
				reports.push({ path: step.path, outcome: 'rolled-back' });
			} catch (cause) {
				reports.push({ path: step.path, outcome: 'conflict', message: messageOf(cause) });
			}
		}
		return reports;
	}

	private async abortBatch(
		plan: RepairPlan,
		files: readonly MementoFile[],
		written: readonly WrittenStep[],
		cause: unknown,
	): Promise<Result<BatchReport, RepairError>> {
		const rollbackReports = await this.rollback(written);
		const byPath = new Map(rollbackReports.map((report) => [report.path, report]));
		const failedPath =
			cause instanceof PreStateMismatch || cause instanceof SemanticConflict || cause instanceof FileNotFound
				? cause.path
				: undefined;
		const fileReports = files.map((file): FileReport => {
			const rolled = byPath.get(file.path);
			if (rolled !== undefined) return rolled;
			if (file.path === failedPath) {
				return { path: file.path, outcome: outcomeFor(cause), message: messageOf(cause) };
			}
			return { path: file.path, outcome: 'not-written' };
		});
		const partial = rollbackReports.some((report) => report.outcome === 'conflict');
		const state: MementoState = partial ? 'partial' : 'rolled-back';
		const report: BatchReport = {
			batchId: plan.batchId,
			planId: plan.id,
			state,
			files: fileReports,
			message: messageOf(cause),
		};
		if (partial) await this.deps.memento.markPartial(plan.batchId, report);
		else await this.deps.memento.markRolledBack(plan.batchId, report);
		this.record(plan, report);
		if (partial) {
			return err({
				kind: 'partial',
				batchId: plan.batchId,
				report,
				message: `rollback could not restore every file: ${rollbackReports
					.filter((entry) => entry.outcome === 'conflict')
					.map((entry) => entry.path)
					.join(', ')}`,
			});
		}
		if (cause instanceof PreStateMismatch) {
			return err({ kind: 'pre_state_mismatch', path: cause.path, message: cause.message });
		}
		if (cause instanceof FileNotFound) {
			return err({ kind: 'not_found', path: cause.path, message: cause.message });
		}
		if (cause instanceof SemanticConflict) {
			return err({ kind: 'conflict', batchId: plan.batchId, report, message: cause.message });
		}
		return err({
			kind: 'vault',
			path: failedPath,
			message: messageOf(cause),
		});
	}

	/** One history entry per batch; only ids and states are logged (T-07-03). */
	private record(plan: RepairPlan, report: BatchReport): void {
		this.deps.history.record({
			batchId: report.batchId,
			planId: plan.id,
			state: report.state,
			at: this.clock(),
			reason: plan.reason,
			files: report.files,
			message: report.message,
		});
		this.deps.log?.(`repair ${plan.batchId}: ${report.state}`);
	}
}

/** What an undo needs; deliberately no queue - the executor is the only entry. */
export interface UndoDeps {
	readonly memento: MementoPort;
	readonly vault: RepairVault;
	readonly history?: HistoryPort;
	readonly now?: () => number;
	readonly log?: (message: string) => void;
	readonly guard?: WriteGuard;
}

/**
 * Atomically restores one applied batch: classify every file against its
 * before/after image, refuse all-or-none on any conflict, restore in reverse
 * order through the same verified write shape, and mark the batch `undone` only
 * after every restore verified. Enters no queue itself - `executor.undo` is the
 * single entry - and a second undo writes nothing.
 */
export async function undoBatch(
	batchId: string,
	deps: UndoDeps,
): Promise<Result<UndoReport, RepairError>> {
	const batch = await deps.memento.load(batchId);
	if (batch === null) {
		return err({ kind: 'not_applied', batchId, message: `no repair batch ${batchId} is recorded` });
	}
	if (batch.state === 'undone') {
		return err({
			kind: 'already_undone',
			batchId,
			message: `batch ${batchId} is already undone; nothing was written`,
		});
	}
	if (batch.state !== 'applied') {
		return err({
			kind: 'not_applied',
			batchId,
			message: `batch ${batchId} is ${batch.state}, not applied - nothing to undo`,
		});
	}

	const classified: {
		file: MementoFile;
		classification: 'already-restored' | 'restorable' | 'conflict';
	}[] = [];
	try {
		for (const file of batch.files) {
			const current = await deps.vault.read(file.path);
			classified.push({
				file,
				classification:
					current === file.before
						? 'already-restored'
						: current === file.after
							? 'restorable'
							: 'conflict',
			});
		}
	} catch (cause) {
		return err({ kind: 'vault', message: `undo could not read the batch files: ${messageOf(cause)}` });
	}
	const conflicts = classified.filter((entry) => entry.classification === 'conflict');
	if (conflicts.length > 0) {
		const report: UndoReport = {
			batchId,
			state: 'applied',
			files: classified.map((entry) => ({
				path: entry.file.path,
				outcome: entry.classification === 'conflict' ? 'conflict' : 'not-written',
			})),
			message: 'undo refused: some files changed after the repair',
		};
		return err({
			kind: 'conflict',
			batchId,
			report,
			message: `undo refused: ${conflicts.map((entry) => entry.file.path).join(', ')} changed after the repair`,
		});
	}

	const order = [...classified].reverse();
	const reports: FileReport[] = [];
	for (const [position, entry] of order.entries()) {
		if (entry.classification === 'already-restored') {
			reports.push({ path: entry.file.path, outcome: 'already-restored' });
			continue;
		}
		try {
			await writeGuarded(deps.guard, deps.vault, entry.file.path, entry.file.after, entry.file.before);
			reports.push({ path: entry.file.path, outcome: 'restored' });
		} catch (cause) {
			reports.push({ path: entry.file.path, outcome: 'conflict', message: messageOf(cause) });
			const untouched = order
				.slice(position + 1)
				.map((rest): FileReport => ({ path: rest.file.path, outcome: 'not-written' }));
			const report: UndoReport = {
				batchId,
				state: 'applied',
				files: [...reports, ...untouched],
				message: 'undo stopped after a failed restore; the batch stays applied',
			};
			return err({
				kind: 'partial',
				batchId,
				report,
				message: `undo could not restore ${entry.file.path}: ${messageOf(cause)}`,
			});
		}
	}

	await deps.memento.markUndone(batchId);
	const report: UndoReport = { batchId, state: 'undone', files: [...reports].reverse() };
	deps.history?.record({
		batchId,
		state: 'undone',
		at: deps.now?.() ?? Date.now(),
		reason: batch.reason,
		files: report.files,
	});
	deps.log?.(`repair ${batchId}: undone`);
	return { ok: true, value: report };
}

/** Applies the step to a pre-image; the managed line is the only appended shape. */
function afterForStep(step: RepairStep, before: string): string {
	switch (step.kind) {
		case 'append-link':
			return appendManagedLink(before, step.linktext);
	}
}

/** The repair would be a duplicate: the managed line is already in the file. */
function semanticCheckFails(step: RepairStep, data: string): boolean {
	switch (step.kind) {
		case 'append-link':
			return data.includes(managedLinkLine(step.linktext));
	}
}

/**
 * The one verified write shape shared by forward writes, rollbacks and undo:
 * `vault.process`, throwing inside the callback before any write on a pre-state
 * mismatch or a failed semantic check, then re-checking what was written.
 */
async function writeGuarded(
	guard: WriteGuard | undefined,
	vault: RepairVault,
	path: string,
	expected: string,
	next: string,
	semanticCheckFails?: (data: string) => boolean,
): Promise<void> {
	const written = await vault.process(path, (data) => {
		const run = () => {
			if (data !== expected) throw new PreStateMismatch(path);
			if (semanticCheckFails?.(data) === true) {
				throw new SemanticConflict(path, `the basis for repairing ${path} no longer holds`);
			}
			return next;
		};
		return guard === undefined ? run() : guard.run(run);
	});
	if (written !== next) throw new PreStateMismatch(path);
}

function outcomeFor(cause: unknown): FileReport['outcome'] {
	if (cause instanceof PreStateMismatch) return 'pre-state-mismatch';
	if (cause instanceof FileNotFound) return 'not-found';
	if (cause instanceof SemanticConflict) return 'conflict';
	return 'not-written';
}

function messageOf(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}
