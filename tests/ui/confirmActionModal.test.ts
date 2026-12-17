import { App } from 'obsidian';
import { describe, expect, it } from 'vitest';
import { ConfirmActionModal } from '../../src/ui/confirmActionModal';

/**
 * The mocked Modal calls onOpen synchronously and auto-closes on a zero-delay
 * timer, so every interaction happens synchronously after confirm() and the
 * promise result is asserted afterwards.
 */
function createApp(): App {
	return App.createConfigured__({ files: {} });
}

function buttons(modal: ConfirmActionModal): HTMLButtonElement[] {
	return Array.from(modal.contentEl.querySelectorAll('button'));
}

function buttonByText(modal: ConfirmActionModal, text: string): HTMLButtonElement | undefined {
	return buttons(modal).find((button) => button.textContent === text);
}

describe('ConfirmActionModal', () => {
	describe('confirm', () => {
		it('resolves true only when the Apply button is clicked', async () => {
			const modal = new ConfirmActionModal(createApp());
			const answer = modal.confirm({ title: 'Confirm?', message: 'Proceed?' });
			buttonByText(modal, 'Apply')?.click();
			await expect(answer).resolves.toBe(true);
		});

		it('resolves false when Cancel is clicked, so the caller never hangs', async () => {
			const modal = new ConfirmActionModal(createApp());
			const answer = modal.confirm({ title: 'Confirm?', message: 'Proceed?' });
			buttonByText(modal, 'Cancel')?.click();
			await expect(answer).resolves.toBe(false);
		});

		it('resolves false when the modal is closed without a decision (Esc path)', async () => {
			const modal = new ConfirmActionModal(createApp());
			const answer = modal.confirm({ title: 'Confirm?', message: 'Proceed?' });
			modal.close();
			await expect(answer).resolves.toBe(false);
		});

		it('resolves false when the mock auto-closes before any click', async () => {
			const modal = new ConfirmActionModal(createApp());
			const answer = modal.confirm({ title: 'Confirm?', message: 'Proceed?' });
			await expect(answer).resolves.toBe(false);
		});

		it('returns the same promise on a second confirm (one-shot modal)', async () => {
			const modal = new ConfirmActionModal(createApp());
			const first = modal.confirm({ title: 'Confirm?', message: 'Proceed?' });
			const second = modal.confirm({ title: 'Again?', message: 'Other?' });
			expect(second).toBe(first);
			buttonByText(modal, 'Apply')?.click();
			await expect(first).resolves.toBe(true);
		});
	});

	describe('rendering', () => {
		it('renders title and message as literal text, never markup', async () => {
			const modal = new ConfirmActionModal(createApp());
			const answer = modal.confirm({
				title: 'Confirm <b>undo</b>?',
				message: '<img src=x onerror="alert(1)"> <script>alert(1)</script> <svg onload=alert(1)>',
			});
			expect(modal.titleEl.textContent).toContain('Confirm <b>undo</b>?');
			expect(modal.contentEl.querySelector('img')).toBeNull();
			expect(modal.contentEl.querySelector('script')).toBeNull();
			expect(modal.contentEl.querySelector('svg')).toBeNull();
			const text = modal.contentEl.textContent ?? '';
			expect(text).toContain('<img src=x onerror="alert(1)">');
			expect(text).toContain('<script>alert(1)</script>');
			expect(text).toContain('<svg onload=alert(1)>');
			modal.close();
			await answer;
		});

		it('orders Cancel before Apply and styles Apply as destructive only when requested', async () => {
			const destructive = new ConfirmActionModal(createApp());
			const answer = destructive.confirm({
				title: 'Confirm?',
				message: 'Proceed?',
				destructive: true,
			});
			expect(buttons(destructive).map((button) => button.textContent)).toEqual(['Cancel', 'Apply']);
			const apply = buttonByText(destructive, 'Apply');
			expect(apply?.classList.contains('mod-destructive')).toBe(true);
			expect(apply?.classList.contains('mod-cta')).toBe(false);
			destructive.close();
			await answer;

			const plain = new ConfirmActionModal(createApp());
			const plainAnswer = plain.confirm({ title: 'Confirm?', message: 'Proceed?' });
			expect(buttonByText(plain, 'Apply')?.classList.contains('mod-destructive')).toBe(false);
			plain.close();
			await plainAnswer;
		});

		it('focuses Cancel by default', async () => {
			const modal = new ConfirmActionModal(createApp());
			document.body.appendChild(modal.containerEl);
			const answer = modal.confirm({ title: 'Confirm?', message: 'Proceed?' });
			expect(document.activeElement).toBe(buttonByText(modal, 'Cancel'));
			expect(document.activeElement).not.toBe(buttonByText(modal, 'Apply'));
			modal.close();
			await answer;
			modal.containerEl.remove();
		});
	});

	describe('custom labels and settle-once', () => {
		it('renders custom confirmLabel and cancelLabel verbatim as text', async () => {
			const modal = new ConfirmActionModal(createApp());
			const answer = modal.confirm({
				title: 'Undo repair batch?',
				message: 'Undo batch batch-1?',
				confirmLabel: 'Undo <b>now</b>',
				cancelLabel: 'Keep',
				destructive: true,
			});
			expect(buttons(modal).map((button) => button.textContent)).toEqual(['Keep', 'Undo <b>now</b>']);
			expect(modal.contentEl.querySelector('b')).toBeNull();
			buttonByText(modal, 'Keep')?.click();
			await expect(answer).resolves.toBe(false);
		});

		it('settles at most once whichever of the click and close fires first', async () => {
			const applyFirst = new ConfirmActionModal(createApp());
			const applyAnswer = applyFirst.confirm({ title: 'Confirm?', message: 'Proceed?' });
			buttonByText(applyFirst, 'Apply')?.click();
			applyFirst.close();
			await expect(applyAnswer).resolves.toBe(true);

			const closeFirst = new ConfirmActionModal(createApp());
			const closeAnswer = closeFirst.confirm({ title: 'Confirm?', message: 'Proceed?' });
			const apply = buttonByText(closeFirst, 'Apply');
			closeFirst.close();
			apply?.click();
			await expect(closeAnswer).resolves.toBe(false);
		});
	});
});
