/**
 * The visible index state: one shape the index service publishes and the UI reads,
 * plus the pure derivations over it (worker mode, one-time notice, status text).
 */
import { shouldUseWorker } from './thresholds';

/**
 * How the persisted index is doing this session; mirrors `PersistenceStatus` from the
 * IndexedDB store ('active' | 'disabled' | 'unavailable').
 */
export type PersistenceState = 'active' | 'disabled' | 'unavailable';

/** Where the analysis pass ran: on the main thread or in the worker. */
export type WorkerMode = 'inline' | 'worker';

/** Notes processed out of the total for the current pass. */
export interface IndexProgress {
	processed: number;
	total: number;
}

/** The index state published through {@link INDEX_STATE_EVENT} and `getIndexState()`. */
export interface IndexState {
	/** Completion time of the last finished pass, or null when none ever completed. */
	analyzedAt: number | null;
	/** Time of the last observed metadata/vault event, or null when none arrived yet. */
	lastMetadataEventAt: number | null;
	/** Notes changed since the last pass. */
	changesSince: number;
	/** Notes dropped because their files disappeared. */
	prunedCount: number;
	persistence: PersistenceState;
	workerMode: WorkerMode;
	progress: IndexProgress;
}

/** Workspace event carrying the latest {@link IndexState}. */
export const INDEX_STATE_EVENT = 'sgh:index-state';
/** Workspace event carrying the latest {@link IndexProgress}. */
export const INDEX_PROGRESS_EVENT = 'sgh:index-progress';

/** The state before any pass ran: never analyzed, nothing counted. */
export function initialIndexState(): IndexState {
	return {
		analyzedAt: null,
		lastMetadataEventAt: null,
		changesSince: 0,
		prunedCount: 0,
		persistence: 'active',
		workerMode: 'inline',
		progress: { processed: 0, total: 0 },
	};
}

/** The worker mode for a vault of `noteCount` notes at the given threshold. */
export function workerModeFor(noteCount: number, workerThreshold?: number): WorkerMode {
	return shouldUseWorker(noteCount, workerThreshold) ? 'worker' : 'inline';
}

/** Whether the one-time worker-mode Notice should fire for this state. */
export function shouldNotifyWorkerMode(state: IndexState, alreadyNotified: boolean): boolean {
	return state.workerMode === 'worker' && !alreadyNotified;
}

/** Human-readable status line: "analyzed at HH:MM, N changes since" or the never-analyzed form. */
export function formatIndexStatus(state: IndexState): string {
	// T-04-16: never invent a timestamp - analyzedAt is null until a pass completed.
	if (state.analyzedAt === null) return 'Index not analyzed yet';
	const time = new Date(state.analyzedAt);
	const hh = String(time.getHours()).padStart(2, '0');
	const mm = String(time.getMinutes()).padStart(2, '0');
	const pruned = state.prunedCount > 0 ? `, ${state.prunedCount} pruned` : '';
	const persistence = state.persistence === 'active' ? '' : ' (persistence disabled)';
	return `analyzed at ${hh}:${mm}, ${state.changesSince} changes since${pruned}${persistence}`;
}
