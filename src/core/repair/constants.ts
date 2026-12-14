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
	/**
	 * The semantic-conflict gate. It decides only what may be pre-selected or
	 * auto-suggested - a destructive resolution always needs an explicit winner.
	 */
	readonly conflict: {
		/** Minimum winner confidence to pre-select anything. */
		readonly autoSuggestMin: number;
		/** Minimum winner-minus-runner-up confidence gap to pre-select. */
		readonly minMargin: number;
		/** When true, an ai_generated candidate is never pre-selected over an explicit one. */
		readonly aiNeverAuto: boolean;
	};
}

/** The shipped defaults: 50 batches or 16 MB, and a conservative conflict gate. */
export const DEFAULT_REPAIR_CONSTANTS: RepairConstants = Object.freeze({
	memento: Object.freeze({ maxBatches: 50, maxBytes: 16 * 1024 * 1024 }),
	conflict: Object.freeze({ autoSuggestMin: 0.8, minMargin: 0.2, aiNeverAuto: true }),
});
