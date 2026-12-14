/**
 * The repair subsystem's tunables in one place: every module receives them as
 * constructor options, so tests and wiring can inject a different budget and no
 * implementation reads a literal.
 */

/** Caps and budgets of the repair subsystem. */
export interface RepairConstants {
	/** Memento journal bounds; the store evicts least-recently-accessed records first. */
	readonly memento: {
		/** Maximum persisted batches - the undo history depth. */
		readonly maxBatches: number;
		/** Maximum serialized bytes of the persisted journal. */
		readonly maxBytes: number;
	};
}

/** The shipped defaults: 50 batches or 16 MB, whichever binds first. */
export const DEFAULT_REPAIR_CONSTANTS: RepairConstants = Object.freeze({
	memento: Object.freeze({ maxBatches: 50, maxBytes: 16 * 1024 * 1024 }),
});
