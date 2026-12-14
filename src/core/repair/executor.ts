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
import type {
	BatchReport,
	HistoryPort,
	MementoPort,
	RepairError,
	RepairPlan,
	RepairVault,
	UndoReport,
} from './repairPlan';

export interface RepairExecutorDeps {
	readonly queue: SerialQueue;
	readonly memento: MementoPort;
	readonly history: HistoryPort;
	readonly vault: RepairVault;
	readonly now?: () => number;
	readonly log?: (message: string) => void;
}

export class RepairExecutor {
	private readonly inFlightPaths = new Set<string>();
	private writeCallbackDepth = 0;

	constructor(private readonly deps: RepairExecutorDeps) {}

	/** True while a write callback or a batch write is in flight. */
	isBusy(): boolean {
		return this.writeCallbackDepth > 0 || this.inFlightPaths.size > 0;
	}

	async execute(plan: RepairPlan): Promise<Result<BatchReport, RepairError>> {
		void plan;
		return err({ kind: 'vault', message: 'repair executor is not implemented yet' });
	}

	async undo(batchId: string): Promise<Result<UndoReport, RepairError>> {
		void batchId;
		return err({ kind: 'vault', message: 'repair executor is not implemented yet' });
	}
}
