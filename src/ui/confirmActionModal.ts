/**
 * RED stub - final signatures only; the implementation lands in GREEN.
 */
import { Modal } from 'obsidian';

export interface ConfirmActionRequest {
	readonly title: string;
	readonly message: string;
	readonly confirmLabel?: string;
	readonly cancelLabel?: string;
	readonly destructive?: boolean;
}

export class ConfirmActionModal extends Modal {
	confirm(_request: ConfirmActionRequest): Promise<boolean> {
		return Promise.resolve(false);
	}
}
