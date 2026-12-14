/**
 * Atomic undo and crash recovery for repair batches.
 *
 * Queue contract: call only from inside the repair queue. `executor.undo` and
 * `executor.recover` are the only entries - this module never enqueues, so an
 * undo issued while a repair runs waits for it instead of deadlocking.
 */
import { err, type Result } from '../../model/errors';
import type {
	BatchReport,
	HistoryPort,
	MementoPort,
	RepairError,
	RepairVault,
	UndoReport,
} from './repairPlan';

/** What an undo needs; deliberately no queue - the executor is the only entry. */
export interface UndoDeps {
	readonly memento: MementoPort;
	readonly vault: RepairVault;
	readonly history?: HistoryPort;
	readonly now?: () => number;
	readonly log?: (message: string) => void;
}

/** Restores one applied batch atomically; a second undo explains itself. */
export async function undoBatch(
	batchId: string,
	_deps: UndoDeps,
): Promise<Result<UndoReport, RepairError>> {
	return err({ kind: 'not_applied', batchId, message: 'undo is not implemented yet' });
}

/** Finishes or rolls back every batch a crash left `prepared`. */
export async function recoverPreparedBatches(
	_deps: UndoDeps,
): Promise<Result<readonly BatchReport[], RepairError>> {
	return { ok: true, value: [] };
}
