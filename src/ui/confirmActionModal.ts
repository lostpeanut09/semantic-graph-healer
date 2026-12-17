import { Modal, Setting } from 'obsidian';

/** Everything the plain confirmation modal renders; all values are text only. */
export interface ConfirmActionRequest {
	readonly title: string;
	readonly message: string;
	readonly confirmLabel?: string;
	readonly cancelLabel?: string;
	readonly destructive?: boolean;
}

/**
 * Promise-based confirmation for non-plan actions (for example URI undo):
 * renders title and message as text nodes and settles exactly once - true only
 * on Apply, false on Cancel, close or Esc - so no caller hangs on a dismissed
 * dialog (T-12-07). A dismissed or auto-closed modal can never be mistaken for
 * confirmation; only an explicit Apply click resolves true.
 */
export class ConfirmActionModal extends Modal {
	private answer: Promise<boolean> | null = null;
	private settle: ((confirmed: boolean) => void) | null = null;
	private settled = false;
	private request: ConfirmActionRequest | null = null;

	/**
	 * Opens the modal and resolves true only when the user clicks Apply.
	 * One-shot: a second call returns the same promise instead of reopening.
	 */
	confirm(request: ConfirmActionRequest): Promise<boolean> {
		if (this.answer) return this.answer;
		this.request = request;
		const answer = new Promise<boolean>((resolve) => {
			this.settle = resolve;
		});
		this.answer = answer;
		this.open();
		return answer;
	}

	override onOpen(): void {
		this.contentEl.empty();
		const request = this.request;
		if (!request) return;
		this.setTitle(request.title);
		this.contentEl.createEl('p', { cls: 'sgh-confirm-message', text: request.message });
		this.renderActions(request);
	}

	override onClose(): void {
		this.contentEl.empty();
		this.settleWith(false);
	}

	/** Cancel first (and focused), Apply second as the confirm action. */
	private renderActions(request: ConfirmActionRequest): void {
		const buttons: HTMLButtonElement[] = [];
		const actions = new Setting(this.contentEl).setClass('sgh-confirm-actions');
		actions.addButton((button) => {
			buttons.push(button.buttonEl);
			button.setButtonText(request.cancelLabel ?? 'Cancel').onClick(() => {
				this.decide(false);
			});
		});
		actions.addButton((button) => {
			buttons.push(button.buttonEl);
			const confirmButton = button.setButtonText(request.confirmLabel ?? 'Apply');
			if (request.destructive === true) confirmButton.setDestructive();
			button.onClick(() => {
				this.decide(true);
			});
		});
		buttons[0]?.focus();
	}

	/** A button decided: settle and hide, so the caller continues exactly once. */
	private decide(confirmed: boolean): void {
		this.settleWith(confirmed);
		this.close();
	}

	/** Resolves the promise at most once; a later onClose is a no-op. */
	private settleWith(confirmed: boolean): void {
		if (this.settled) return;
		this.settled = true;
		const settle = this.settle;
		this.settle = null;
		settle?.(confirmed);
	}
}
