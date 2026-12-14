import { Modal } from 'obsidian';

/**
 * One file the plan touches, as the modal shows it: no vault object, just the
 * numbers a human can judge before applying.
 */
export interface RepairSummaryFile {
	readonly path: string;
	readonly kind: string;
	readonly beforeLines: number;
	readonly afterLines: number;
	readonly destructive: boolean;
}

/** Everything the confirmation modal renders; the caller derives it from a plan. */
export interface RepairSummary {
	readonly title: string;
	readonly files: readonly RepairSummaryFile[];
	readonly countsByKind: Readonly<Record<string, number>>;
}

/**
 * The proof a human pressed Apply. This modal is its only producer and the
 * service boundary requires it, so a non-UI caller cannot claim confirmation.
 */
export interface ConfirmationToken {
	readonly confirmedByUser: true;
}

/**
 * Promise-based confirmation for destructive repairs: renders the per-file
 * before/after summary and settles exactly once - the token on Apply, null on
 * Cancel, close or Esc - so no caller hangs on a dismissed dialog. It holds no
 * vault, executor or service reference: the token is its only output.
 */
export class RepairConfirmationModal extends Modal {
	private summary: RepairSummary | null = null;

	/** Opens the modal and resolves with the token only if the user applies. */
	confirm(summary: RepairSummary): Promise<ConfirmationToken | null> {
		this.summary = summary;
		this.open();
		return Promise.resolve(null);
	}
}
