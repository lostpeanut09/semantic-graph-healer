import { Modal, Setting } from 'obsidian';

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
	/** The plan this summary was derived from: the token is bound to it. */
	readonly planId: string;
	readonly files: readonly RepairSummaryFile[];
	readonly countsByKind: Readonly<Record<string, number>>;
}

/**
 * The proof a human pressed Apply. This modal is its only producer and the
 * service boundary requires it, so a non-UI caller cannot claim confirmation
 * (T-07-14). It names the plan the user actually saw, and the service accepts
 * each token once: it neither authorizes a different plan nor a second apply.
 */
export interface ConfirmationToken {
	readonly confirmedByUser: true;
	readonly planId: string;
}

/**
 * Promise-based confirmation for destructive repairs: renders the per-file
 * before/after summary and settles exactly once - the token on Apply, null on
 * Cancel, close or Esc - so no caller hangs on a dismissed dialog. It holds no
 * vault, executor or service reference: the token is its only output.
 *
 * Every value is rendered as a text node through `createEl`/`createSpan` and
 * `Setting` rows, never as raw HTML: a note path is user content and must not
 * become markup (T-07-15).
 */
export class RepairConfirmationModal extends Modal {
	private answer: Promise<ConfirmationToken | null> | null = null;
	private settle: ((token: ConfirmationToken | null) => void) | null = null;
	private settled = false;
	private summary: RepairSummary | null = null;

	/**
	 * Opens the modal and resolves with the token only if the user applies.
	 * One-shot: a second call returns the same promise instead of reopening.
	 */
	confirm(summary: RepairSummary): Promise<ConfirmationToken | null> {
		if (this.answer) return this.answer;
		this.summary = summary;
		const answer = new Promise<ConfirmationToken | null>((resolve) => {
			this.settle = resolve;
		});
		this.answer = answer;
		this.open();
		return answer;
	}

	override onOpen(): void {
		this.contentEl.empty();
		const summary = this.summary;
		if (!summary) return;
		this.setTitle(summary.title);
		this.renderFiles(summary.files);
		this.renderCounts(summary.countsByKind);
		this.renderActions(summary.planId);
	}

	override onClose(): void {
		this.contentEl.empty();
		this.settleWith(null);
	}

	/** One row per file: path, kind with before/after line counts, and the warning marker. */
	private renderFiles(files: readonly RepairSummaryFile[]): void {
		const list = this.contentEl.createDiv({ cls: 'sgh-repair-summary-files' });
		for (const file of files) {
			const row = list.createDiv({ cls: 'sgh-repair-summary-file' });
			row.createSpan({ cls: 'sgh-repair-summary-path', text: file.path });
			row.createSpan({
				cls: 'sgh-repair-summary-change',
				text: `${file.kind}: ${file.beforeLines} \u2192 ${file.afterLines} lines`,
			});
			if (file.destructive) {
				row.createSpan({
					cls: 'mod-warning sgh-repair-summary-destructive',
					text: '\u26a0 Destructive',
				});
			}
		}
	}

	/** One line per operation kind, sorted so the order never depends on the caller's key order. */
	private renderCounts(countsByKind: Readonly<Record<string, number>>): void {
		const counts = this.contentEl.createDiv({ cls: 'sgh-repair-summary-counts' });
		const entries = Object.entries(countsByKind).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		for (const [kind, count] of entries) {
			counts.createDiv({ cls: 'sgh-repair-summary-count', text: `${kind}: ${count}` });
		}
	}

	/** Cancel first (and focused), Apply second as the destructive action. */
	private renderActions(planId: string): void {
		const buttons: HTMLButtonElement[] = [];
		const actions = new Setting(this.contentEl).setClass('sgh-repair-summary-actions');
		actions.addButton((button) => {
			buttons.push(button.buttonEl);
			button.setButtonText('Cancel').onClick(() => {
				this.decide(null);
			});
		});
		actions.addButton((button) => {
			buttons.push(button.buttonEl);
			button
				.setButtonText('Apply')
				.setDestructive()
				.onClick(() => {
					this.decide({ confirmedByUser: true, planId });
				});
		});
		buttons[0]?.focus();
	}

	/** A button decided: settle and hide, so the caller continues exactly once. */
	private decide(token: ConfirmationToken | null): void {
		this.settleWith(token);
		this.close();
	}

	/** Resolves the promise at most once; a later onClose is a no-op. */
	private settleWith(token: ConfirmationToken | null): void {
		if (this.settled) return;
		this.settled = true;
		const settle = this.settle;
		this.settle = null;
		settle?.(token);
	}
}
