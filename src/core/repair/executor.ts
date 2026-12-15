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
	applyFrontmatterTagInsert,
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

/**
 * Per-file progress callbacks, supplied at execute time by the caller (the
 * repair service is the publisher; the executor constructor stays untouched).
 * Invoked after each verified write and each successful rollback restore. A
 * throwing hook is logged and never breaks the write it merely observes.
 */
export interface ExecuteProgressHooks {
	readonly onFileWritten?: (path: string) => void;
	readonly onFileRolledBack?: (path: string) => void;
}

/** A step that already wrote, with both images needed for a reverse rollback. */
interface WrittenStep {
	readonly path: string;
	readonly before: string;
	readonly after: string;
	/** The file did not exist before this batch: rollback deletes it, never rewrites it. */
	readonly created?: boolean;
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
	async execute(
		plan: RepairPlan,
		hooks?: ExecuteProgressHooks,
	): Promise<Result<BatchReport, RepairError>> {
		if (this.writeCallback.active) {
			return err({
				kind: 'writer_busy',
				message: 'a repair write callback is running; a nested repair would deadlock the writer',
			});
		}
		return this.deps.queue.run(() => this.executeBatch(plan, hooks));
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

	private async executeBatch(
		plan: RepairPlan,
		hooks?: ExecuteProgressHooks,
	): Promise<Result<BatchReport, RepairError>> {
		// Group steps per file: same-file steps fold sequentially onto the
		// single before-image into ONE memento entry and ONE write per file.
		// Batch composition guarantees this grouping (mixed-kind same-file
		// items are skipped there), and a hand-built plan gets the same fold
		// instead of a crash - one before/after pair per path, always.
		const stepsByFile = new Map<string, RepairStep[]>();
		for (const step of plan.steps) {
			const group = stepsByFile.get(step.file);
			if (group === undefined) stepsByFile.set(step.file, [step]);
			else group.push(step);
		}

		// Read every pre-image first (never cachedRead) and journal the whole
		// prepared batch before the first write.
		const entries: { steps: readonly RepairStep[]; file: MementoFile }[] = [];
		try {
			for (const [file, steps] of stepsByFile) {
				// A create-file group has no pre-image to read: its before-image is
				// the empty string and existence is re-checked at write time,
				// inside the queue, because the file may appear between now and then.
				const created = steps[0]?.kind === 'create-file';
				if (!created && steps.some((step) => step.kind === 'create-file')) {
					return err({
						kind: 'vault',
						path: file,
						message: `create-file must be the first step for ${file}; a later create would discard earlier content`,
					});
				}
				const before = created ? '' : await this.deps.vault.read(file);
				let current = before;
				let seenCreate = false;
				for (const step of steps) {
					if (step.kind === 'create-file') {
						if (seenCreate) {
							return err({
								kind: 'vault',
								path: file,
								message: `duplicate create-file steps for ${file}`,
							});
						}
						seenCreate = true;
					}
					const after = afterForStep(step, current);
					if (!after.ok) return after;
					current = after.value;
				}
				entries.push({
					steps,
					file: created
						? mementoFileFor(file, before, current, { created: true })
						: mementoFileFor(file, before, current),
				});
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
			const created = entry.file.created === true;
			try {
				if (created) {
					// Existence is re-checked here, inside the queue, immediately before
					// the create: a file that appeared since planning is a typed
					// conflict and is never overwritten (vault.create itself also
					// throws on an existing path - this check keeps it unreachable).
					if (this.deps.vault.getFile(entry.file.path) !== null) {
						throw new SemanticConflict(
							entry.file.path,
							`${entry.file.path} already exists; refusing to overwrite it`,
						);
					}
					await this.createVerified(entry.file.path, entry.file.after);
				} else {
					// Re-fetched by path per step: a rename/delete mid-batch is detected here,
					// never masked by a stale TFile captured before the first write.
					if (this.deps.vault.getFile(entry.file.path) === null) {
						throw new FileNotFound(entry.file.path);
					}
					await this.writeVerified(
						entry.file.path,
						entry.file.before,
						entry.file.after,
						(data) => foldedSemanticCheckFails(entry.steps, data),
					);
				}
			} catch (cause) {
				// The write may have landed even though it failed its post-check: count it
				// as written so the rollback covers it instead of leaving it in place.
				if (cause instanceof PostWriteMismatch) {
					written.push({
						path: entry.file.path,
						before: entry.file.before,
						after: entry.file.after,
						...(created ? { created: true } : {}),
					});
				}
				return this.abortBatch(plan, batch.files, written, cause, hooks);
			}
			written.push({
				path: entry.file.path,
				before: entry.file.before,
				after: entry.file.after,
				...(created ? { created: true } : {}),
			});
			this.notifyWritten(plan, entry.file.path, hooks);
		}

		// `applied` only after every file really equals its after-content.
		try {
			for (const entry of entries) {
				const current = await this.deps.vault.read(entry.file.path);
				if (current !== entry.file.after) throw new PreStateMismatch(entry.file.path);
			}
		} catch (cause) {
			return this.abortBatch(plan, batch.files, written, cause, hooks);
		}

		// Post-write oracle: a positive parse failure rolls the whole batch back;
		// a timeout is logged as unverified and never treated as corruption.
		if (this.deps.oracle !== undefined) {
			for (const entry of entries) {
				let verdict: PostWriteVerdict;
				try {
					// A folded file is verified once against its final content with its
					// first step as the representative descriptor.
					const representative = entry.steps[0] as RepairStep;
					verdict = await this.deps.oracle.verify(entry.file.path, entry.file.after, representative);
				} catch (cause) {
					return this.abortBatch(plan, batch.files, written, cause, hooks);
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
						hooks,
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

	/**
	 * The one create shape: `vault.create` for a path the caller just verified
	 * absent, then a read-back proving the vault holds exactly the intended
	 * content. A create that loses the race to an existing file is reclassified
	 * as the same typed conflict the pre-check produces.
	 */
	private async createVerified(path: string, next: string): Promise<void> {
		if (this.inFlightPaths.has(path)) throw new Error(`repair already writes ${path}`);
		this.inFlightPaths.add(path);
		try {
			try {
				await this.deps.vault.create(path, next);
			} catch (cause) {
				if (this.deps.vault.getFile(path) !== null) {
					throw new SemanticConflict(path, `${path} already exists; refusing to overwrite it`);
				}
				throw cause;
			}
			const written = await this.deps.vault.read(path);
			if (written !== next) throw new PostWriteMismatch(path);
		} finally {
			this.inFlightPaths.delete(path);
		}
	}

	/** Invokes a progress hook; a throwing observer is logged, never allowed to break the write. */
	private notifyWritten(plan: RepairPlan, path: string, hooks?: ExecuteProgressHooks): void {
		if (hooks?.onFileWritten === undefined) return;
		try {
			hooks.onFileWritten(path);
		} catch (cause) {
			this.deps.log?.(
				`repair ${plan.batchId}: progress hook failed for ${path}: ${messageOf(cause)}`,
			);
		}
	}

	private notifyRolledBack(
		plan: RepairPlan,
		path: string,
		hooks?: ExecuteProgressHooks,
	): void {
		if (hooks?.onFileRolledBack === undefined) return;
		try {
			hooks.onFileRolledBack(path);
		} catch (cause) {
			this.deps.log?.(
				`repair ${plan.batchId}: progress hook failed for ${path}: ${messageOf(cause)}`,
			);
		}
	}

	/** Reverse-chronological rollback from the journal; a refusal is reported, never hidden. */
	private async rollback(
		plan: RepairPlan,
		written: readonly WrittenStep[],
		hooks?: ExecuteProgressHooks,
	): Promise<FileReport[]> {
		const reports: FileReport[] = [];
		for (const step of [...written].reverse()) {
			try {
				if (step.created === true) {
					// Delete-if-byte-equal: the created file is removed only while it
					// still holds exactly the content this batch wrote. Anything
					// else is the user's later content and is never deleted.
					const existed = this.deps.vault.getFile(step.path) !== null;
					if (!existed) {
						reports.push({ path: step.path, outcome: 'already-restored' });
						continue;
					}
					const current = await this.deps.vault.read(step.path);
					if (current !== step.after) {
						throw new SemanticConflict(
							step.path,
							`${step.path} changed since it was created; rollback refuses to delete it`,
						);
					}
					await this.deps.vault.deleteFile(step.path);
					if (this.deps.vault.getFile(step.path) !== null) {
						throw new Error(`delete did not remove ${step.path}`);
					}
					reports.push({ path: step.path, outcome: 'rolled-back' });
				} else {
					await this.writeVerified(step.path, step.after, step.before, () => false);
					reports.push({ path: step.path, outcome: 'rolled-back' });
				}
				this.notifyRolledBack(plan, step.path, hooks);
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
		hooks?: ExecuteProgressHooks,
	): Promise<Result<BatchReport, RepairError>> {
		const rollbackReports = await this.rollback(plan, written, hooks);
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
			return err({
				kind: 'pre_state_mismatch',
				path: cause.path,
				message: cause.message,
				report,
			});
		}
		if (cause instanceof FileNotFound) {
			return err({ kind: 'not_found', path: cause.path, message: cause.message, report });
		}
		if (cause instanceof SemanticConflict) {
			return err({ kind: 'conflict', batchId: plan.batchId, report, message: cause.message });
		}
		return err({
			kind: 'vault',
			path: failedPath,
			message: messageOf(cause),
			report,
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
		case 'create-file':
			// The authored content is the after-image; the fold starts from the
			// empty pre-image of a not-yet-existing file.
			return { ok: true, value: step.content };
		case 'frontmatter-tag-insert':
			return fromLinkEdit(step.file, applyFrontmatterTagInsert(before, {}, step.tag));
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

/**
 * The folded semantic check for one file's step group: each step's basis must
 * hold on the intermediate image produced by the steps before it, exactly as
 * the fold that computed the after-image replayed them.
 */
function foldedSemanticCheckFails(steps: readonly RepairStep[], data: string): boolean {
	let current = data;
	for (const step of steps) {
		if (semanticCheckFails(step, current)) return true;
		const after = afterForStep(step, current);
		if (!after.ok) return true;
		current = after.value;
	}
	return false;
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
		case 'create-file':
			// Creation has no content basis to hold: its precondition is absence,
			// checked inside the queue immediately before vault.create.
			return false;
		case 'frontmatter-tag-insert':
			return !applyFrontmatterTagInsert(data, {}, step.tag).ok;
	}
}

function outcomeFor(cause: unknown): FileReport['outcome'] {
	if (cause instanceof PostWriteMismatch) return 'conflict';
	if (cause instanceof PreStateMismatch) return 'pre-state-mismatch';
	if (cause instanceof FileNotFound) return 'not-found';
	if (cause instanceof SemanticConflict) return 'conflict';
	return 'not-written';
}
