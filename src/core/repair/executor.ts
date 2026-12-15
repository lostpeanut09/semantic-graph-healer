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
import {
	applyBodyLinkEdit,
	applyBodyLinkRemove,
	applyFrontmatterLinkEdit,
	applyFrontmatterLinkInsert,
	applyFrontmatterLinkRemove,
	applyFrontmatterValueRewrite,
	frontmatterRange,
	locateReference,
	repairErrorFromLinkEdit,
	type LinkEditError,
} from './linkEdit';
import {
	PostWriteMismatch,
	PreStateMismatch,
	SemanticConflict,
	WriteGuard,
	messageOf,
	recoverPreparedBatches,
	undoBatch,
	writeGuarded,
} from './undo';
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
	type PostWriteOracle,
	type PostWriteVerdict,
	type RepairError,
	type RepairPlan,
	type RepairStep,
	type RepairVault,
	type UndoReport,
} from './repairPlan';

/** Thrown when a path vanished between steps: the TFile is re-fetched per step, never reused. */
class FileNotFound extends Error {
	constructor(readonly path: string) {
		super(`${path} no longer exists`);
		this.name = 'FileNotFound';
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
	/** Post-write parse oracle; a positive failure rolls back, a timeout only logs. */
	readonly oracle?: PostWriteOracle;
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
				const after = afterForStep(step, before);
				if (!after.ok) return after;
				entries.push({ step, file: mementoFileFor(step.file, before, after.value) });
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
				// The write may have landed even though it failed its post-check: count it
				// as written so the rollback covers it instead of leaving it in place.
				if (cause instanceof PostWriteMismatch) {
					written.push({
						path: entry.step.file,
						before: entry.file.before,
						after: entry.file.after,
					});
				}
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

		// Post-write oracle: a positive parse failure rolls the whole batch back;
		// a timeout is logged as unverified and never treated as corruption.
		if (this.deps.oracle !== undefined) {
			for (const entry of entries) {
				let verdict: PostWriteVerdict;
				try {
					verdict = await this.deps.oracle.verify(entry.file.path, entry.file.after, entry.step);
				} catch (cause) {
					return this.abortBatch(plan, batch.files, written, cause);
				}
				if (verdict === 'parse-failure') {
					return this.abortBatch(
						plan,
						batch.files,
						written,
						new SemanticConflict(
							entry.file.path,
							`the post-write oracle could not parse ${entry.file.path}`,
						),
					);
				}
				if (verdict === 'unverified') {
					this.deps.log?.(
						`repair ${plan.batchId}: ${entry.file.path} left unverified (oracle timeout)`,
					);
				}
			}
		}

		const writtenFiles = (): FileReport[] =>
			entries.map((entry) => ({ path: entry.file.path, outcome: 'written' }));
		try {
			await this.deps.memento.markApplied(plan.batchId);
		} catch (cause) {
			// The vault is already repaired: the report says applied, never a false failure.
			const report: BatchReport = {
				batchId: plan.batchId,
				planId: plan.id,
				state: 'applied',
				files: writtenFiles(),
				message: `the vault is repaired but the journal could not record it: ${messageOf(cause)}`,
			};
			this.record(plan, report);
			return err({
				kind: 'journal',
				batchId: plan.batchId,
				report,
				message: report.message ?? 'the journal could not record the applied batch',
			});
		}
		const report: BatchReport = {
			batchId: plan.batchId,
			planId: plan.id,
			state: 'applied',
			files: writtenFiles(),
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
			cause instanceof PreStateMismatch ||
			cause instanceof PostWriteMismatch ||
			cause instanceof SemanticConflict ||
			cause instanceof FileNotFound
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
		// History first: the vault outcome is true even when the journal write fails.
		this.record(plan, report);
		try {
			if (partial) await this.deps.memento.markPartial(plan.batchId, report);
			else await this.deps.memento.markRolledBack(plan.batchId, report);
		} catch (cause) {
			this.deps.log?.(
				`repair ${plan.batchId}: could not persist the ${state} state: ${messageOf(cause)}`,
			);
		}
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

/** Applies the step to a pre-image; a splice failure is typed before any write. */
function afterForStep(step: RepairStep, before: string): Result<string, RepairError> {
	switch (step.kind) {
		case 'append-link':
			return { ok: true, value: appendManagedLink(before, step.linktext) };
		case 'frontmatter-link-edit':
			return fromLinkEdit(step.file, applyFrontmatterLinkEdit(before, {}, step.from, step.to));
		case 'frontmatter-link-insert':
			return fromLinkEdit(
				step.file,
				applyFrontmatterLinkInsert(before, {}, step.key, step.linktext),
			);
		case 'body-link-edit':
			return fromLinkEdit(step.file, applyBodyLinkEdit(before, step.from, step.to));
		case 'frontmatter-value-rewrite':
			return fromLinkEdit(
				step.file,
				applyFrontmatterValueRewrite(before, {}, step.key, step.from, step.to),
			);
		case 'frontmatter-link-remove':
			return fromLinkEdit(
				step.file,
				applyFrontmatterLinkRemove(before, {}, step.key, step.linktext),
			);
		case 'body-link-remove':
			return fromLinkEdit(step.file, applyBodyLinkRemove(before, step.linktext));
	}
}

/** Narrows a link-edit failure into the repair error union. */
function fromLinkEdit(
	path: string,
	result: Result<string, LinkEditError>,
): Result<string, RepairError> {
	if (result.ok) return result;
	return { ok: false, error: repairErrorFromLinkEdit(path, result.error) };
}

/** The repair would be a duplicate or the splice basis no longer holds. */
function semanticCheckFails(step: RepairStep, data: string): boolean {
	switch (step.kind) {
		case 'append-link':
			return data.includes(managedLinkLine(step.linktext));
		case 'frontmatter-link-edit':
			return !applyFrontmatterLinkEdit(data, {}, step.from, step.to).ok;
		case 'frontmatter-link-insert': {
			const range = frontmatterRange(data, {});
			if (range === null) return true;
			return locateReference(
				data,
				{ link: step.linktext, original: step.linktext },
				{ frontmatter: range },
			).ok;
		}
		case 'body-link-edit':
			return !applyBodyLinkEdit(data, step.from, step.to).ok;
		case 'frontmatter-value-rewrite':
			return !applyFrontmatterValueRewrite(data, {}, step.key, step.from, step.to).ok;
		case 'frontmatter-link-remove':
			return !applyFrontmatterLinkRemove(data, {}, step.key, step.linktext).ok;
		case 'body-link-remove':
			return !applyBodyLinkRemove(data, step.linktext).ok;
	}
}

function outcomeFor(cause: unknown): FileReport['outcome'] {
	if (cause instanceof PostWriteMismatch) return 'conflict';
	if (cause instanceof PreStateMismatch) return 'pre-state-mismatch';
	if (cause instanceof FileNotFound) return 'not-found';
	if (cause instanceof SemanticConflict) return 'conflict';
	return 'not-written';
}
