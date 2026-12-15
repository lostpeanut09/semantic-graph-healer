/**
 * Atomic undo and crash recovery for repair batches.
 *
 * Queue contract: call only from inside the repair queue. `executor.undo` and
 * `executor.recover` are the only entries - this module never enqueues, so an
 * undo issued while a repair runs waits for it instead of deadlocking.
 *
 * This module also owns the one verified write shape and the callback-scoped
 * re-entrancy guard. The primitive is shared by forward writes, rollbacks and
 * restores; it lives here because the executor already depends on this module
 * for undo/recover, and the reverse import would be a cycle.
 */
import { err, type Result } from '../../model/errors';
import type {
	BatchReport,
	FileReport,
	HistoryPort,
	MementoBatch,
	MementoFile,
	MementoPort,
	RepairError,
	RepairVault,
	UndoReport,
} from './repairPlan';

/** Thrown inside a `vault.process` callback: the file changed since it was read. */
export class PreStateMismatch extends Error {
	constructor(readonly path: string) {
		super(`${path} changed since it was read`);
		this.name = 'PreStateMismatch';
	}
}

/** Thrown inside a `vault.process` callback: the reason for the repair no longer holds. */
export class SemanticConflict extends Error {
	constructor(
		readonly path: string,
		message: string,
	) {
		super(message);
		this.name = 'SemanticConflict';
	}
}

/**
 * Thrown after a write when the vault reports content other than what the
 * callback produced: the write landed, but the file is not the expected image,
 * so the step must be rolled back like any other written step.
 */
export class PostWriteMismatch extends Error {
	constructor(readonly path: string) {
		super(`${path} does not hold the content that was written`);
		this.name = 'PostWriteMismatch';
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

/**
 * The one verified write shape shared by forward writes, rollbacks and undo:
 * `vault.process`, throwing inside the callback before any write on a pre-state
 * mismatch or a failed semantic check, then re-checking what was written.
 */
export async function writeGuarded(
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
	if (written !== next) throw new PostWriteMismatch(path);
}

/** A human-readable message for any thrown value without leaking an exception shape. */
export function messageOf(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

/** What an undo or recovery needs; deliberately no queue - the executor is the only entry. */
export interface UndoDeps {
	readonly memento: MementoPort;
	readonly vault: RepairVault;
	readonly history?: HistoryPort;
	readonly now?: () => number;
	readonly log?: (message: string) => void;
	readonly guard?: WriteGuard;
}

/**
 * Atomically restores one applied (or crash-`partial`) batch: classify every
 * file against its before/after image, refuse all-or-none on any conflict,
 * restore in reverse order through the same verified write shape, and mark the
 * batch `undone` only after every restore verified. A `partial` batch is
 * undoable so a crash never strands the vault without a path back. Enters no
 * queue itself - `executor.undo` is the single entry - and a second undo writes
 * nothing.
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
	if (batch.state !== 'applied' && batch.state !== 'partial') {
		return err({
			kind: 'not_applied',
			batchId,
			message: `batch ${batchId} is ${batch.state}, not applied or partial - nothing to undo`,
		});
	}

	const classified: {
		file: MementoFile;
		classification: 'already-restored' | 'restorable' | 'conflict';
	}[] = [];
	try {
		for (const file of batch.files) {
			if (file.created === true) {
				// A created file has no before-image to restore: absent means the
				// restore already happened (idempotent), byte-equal to the
				// after-image means deletable, anything else is later user
				// content and conflicts - it is never deleted.
				const classification =
					deps.vault.getFile(file.path) === null
						? 'already-restored'
						: (await deps.vault.read(file.path)) === file.after
							? 'restorable'
							: 'conflict';
				classified.push({ file, classification });
				continue;
			}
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
	const restored: MementoFile[] = [];
	for (const [position, entry] of order.entries()) {
		if (entry.classification === 'already-restored') {
			reports.push({ path: entry.file.path, outcome: 'already-restored' });
			continue;
		}
		try {
			if (entry.file.created === true) {
				// Classification proved byte-equality earlier; re-verify right
				// before deleting so an intervening edit is never deleted.
				const current =
					deps.vault.getFile(entry.file.path) === null
						? null
						: await deps.vault.read(entry.file.path);
				if (current !== null && current !== entry.file.after) {
					throw new Error(`${entry.file.path} changed after creation; refusing to delete`);
				}
				if (current !== null) {
					await deps.vault.deleteFile(entry.file.path);
					if (deps.vault.getFile(entry.file.path) !== null) {
						throw new Error(`delete did not remove ${entry.file.path}`);
					}
				}
			} else {
				await writeGuarded(deps.guard, deps.vault, entry.file.path, entry.file.after, entry.file.before);
			}
			reports.push({ path: entry.file.path, outcome: 'restored' });
			restored.push(entry.file);
		} catch (cause) {
			// Compensating transaction: every file this undo already restored is
			// re-applied in forward order, so a failed undo never leaves the vault
			// mixed. Only a failing compensation persists a partial state.
			const compensated = await reapplyRestored(restored, deps);
			reports.push({ path: entry.file.path, outcome: 'conflict', message: messageOf(cause) });
			const untouched = order
				.slice(position + 1)
				.map((rest): FileReport => ({ path: rest.file.path, outcome: 'not-written' }));
			const mixed = compensated.filter((report) => report.outcome === 'conflict');
			if (mixed.length > 0) {
				const report: UndoReport = {
					batchId,
					state: 'partial',
					files: [...reports, ...compensated, ...untouched],
					message:
						'undo failed and the compensating re-apply could not restore every file; the batch is partial',
				};
				try {
					await deps.memento.markPartial(batchId, report);
				} catch (persistCause) {
					deps.log?.(
						`repair ${batchId}: could not persist the partial undo state: ${messageOf(persistCause)}`,
					);
				}
				deps.history?.record({
					batchId,
					state: 'partial',
					at: deps.now?.() ?? Date.now(),
					reason: batch.reason,
					files: report.files,
					message: report.message,
				});
				return err({
					kind: 'partial',
					batchId,
					report,
					message: `undo could not restore ${entry.file.path}: ${messageOf(cause)}`,
				});
			}
			const report: UndoReport = {
				batchId,
				state: 'applied',
				files: [...reports, ...compensated, ...untouched],
				message: 'undo stopped after a failed restore; every restored file was re-applied',
			};
			return err({
				kind: 'partial',
				batchId,
				report,
				message: `undo could not restore ${entry.file.path}: ${messageOf(cause)}`,
			});
		}
	}

	const report: UndoReport = { batchId, state: 'undone', files: [...reports].reverse() };
	try {
		await deps.memento.markUndone(batchId);
	} catch (cause) {
		// The vault is restored: report that truth and the journal failure, never a false one.
		const message = `the vault is restored but the journal could not record it: ${messageOf(cause)}`;
		const failed: UndoReport = { ...report, message };
		deps.history?.record({
			batchId,
			state: 'undone',
			at: deps.now?.() ?? Date.now(),
			reason: batch.reason,
			files: report.files,
			message,
		});
		return err({ kind: 'journal', batchId, report: failed, message });
	}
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

/**
 * The compensating half of a failed undo: re-applies the files this undo already
 * restored, in forward order (the reverse of the restore order), so the batch is
 * back in its applied state. Every outcome is reported, never hidden.
 */
async function reapplyRestored(files: readonly MementoFile[], deps: UndoDeps): Promise<FileReport[]> {
	const reports: FileReport[] = [];
	for (const file of [...files].reverse()) {
		try {
			if (file.created === true) {
				// The undo deleted this file; re-applying the batch recreates it
				// with exactly the created content.
				await deps.vault.create(file.path, file.after);
				if ((await deps.vault.read(file.path)) !== file.after) {
					throw new Error(`${file.path} does not hold the content that was written`);
				}
			} else {
				await writeGuarded(deps.guard, deps.vault, file.path, file.before, file.after);
			}
			reports.push({ path: file.path, outcome: 'written' });
		} catch (cause) {
			reports.push({ path: file.path, outcome: 'conflict', message: messageOf(cause) });
		}
	}
	return reports;
}

/** How one journaled file looks now, by exact content against its images. */
type RecoveryClassification = 'applied' | 'not-applied' | 'conflict';
/** One file's crash classification plus why it could not be read, if it could not. */
interface ClassifiedFile {
	readonly file: MementoFile;
	readonly classification: RecoveryClassification;
	readonly message?: string;
}

/**
 * Finishes or rolls back every batch a crash left `prepared`, one batch at a
 * time: classify each file by exact content (after -> applied, before ->
 * not-applied, anything else -> conflict), then
 * - all applied: mark the batch applied;
 * - none applied and no conflict: mark it rolled-back (nothing was written);
 * - otherwise: mark it partial, keeping applied files and never writing a file
 *   whose content matches neither image.
 *
 * Enters no queue itself - `executor.recover` is the single entry.
 */
export async function recoverPreparedBatches(
	deps: UndoDeps,
): Promise<Result<readonly BatchReport[], RepairError>> {
	let prepared: readonly MementoBatch[];
	try {
		prepared = await deps.memento.scanPrepared();
	} catch (cause) {
		return err({
			kind: 'vault',
			message: `recovery could not scan the journal: ${messageOf(cause)}`,
		});
	}
	const reports: BatchReport[] = [];
	for (const batch of prepared) {
		reports.push(await recoverBatch(batch, deps));
	}
	return { ok: true, value: reports };
}

/** Classifies and persists one prepared batch; never writes a conflicted file. */
async function recoverBatch(batch: MementoBatch, deps: UndoDeps): Promise<BatchReport> {
	const classified: ClassifiedFile[] = [];
	for (const file of batch.files) {
		try {
			if (file.created === true) {
				// Same absent/after/other rule as undo: absent is not-applied,
				// byte-equal to the after-image is applied, anything else is a
				// conflict recovery must never write over.
				const classification =
					deps.vault.getFile(file.path) === null
						? 'not-applied'
						: (await deps.vault.read(file.path)) === file.after
							? 'applied'
							: 'conflict';
				classified.push({ file, classification });
				continue;
			}
			const current = await deps.vault.read(file.path);
			classified.push({
				file,
				classification:
					current === file.after
						? 'applied'
						: current === file.before
							? 'not-applied'
							: 'conflict',
			});
		} catch (cause) {
			// Unreadable is not restorable: report it, never write it.
			classified.push({ file, classification: 'conflict', message: messageOf(cause) });
		}
	}
	const applied = classified.filter((entry) => entry.classification === 'applied');
	const conflicts = classified.filter((entry) => entry.classification === 'conflict');

	let report: BatchReport;
	if (conflicts.length === 0 && applied.length === classified.length) {
		report = {
			batchId: batch.batchId,
			state: 'applied',
			files: classified.map((entry) => ({ path: entry.file.path, outcome: 'written' })),
		};
		await deps.memento.markApplied(batch.batchId);
	} else if (conflicts.length === 0 && applied.length === 0) {
		report = {
			batchId: batch.batchId,
			state: 'rolled-back',
			files: classified.map((entry) => ({
				path: entry.file.path,
				outcome: 'already-restored',
			})),
		};
		await deps.memento.markRolledBack(batch.batchId, report);
	} else {
		report = {
			batchId: batch.batchId,
			state: 'partial',
			files: classified.map((entry) => ({
				path: entry.file.path,
				outcome:
					entry.classification === 'applied'
						? 'written'
						: entry.classification === 'not-applied'
							? 'already-restored'
							: 'conflict',
				...(entry.message === undefined ? {} : { message: entry.message }),
			})),
			message: 'crash recovery: the batch mixes applied, untouched and conflicted files',
		};
		await deps.memento.markPartial(batch.batchId, report);
	}
	deps.history?.record({
		batchId: batch.batchId,
		state: report.state,
		at: deps.now?.() ?? Date.now(),
		reason: batch.reason,
		files: report.files,
		message: report.message,
	});
	deps.log?.(`repair ${batch.batchId}: recovered ${report.state}`);
	return report;
}
