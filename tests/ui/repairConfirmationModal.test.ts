import { App } from 'obsidian';
import { describe, expect, it } from 'vitest';
import {
	RepairConfirmationModal,
	type RepairSummary,
} from '../../src/ui/repairConfirmationModal';

/**
 * The mocked Modal calls onOpen synchronously and auto-closes on a zero-delay timer
 * (07-RESEARCH Q7, Pitfall 13), so every interaction happens synchronously after
 * confirm() and the promise result is asserted afterwards.
 */
function createApp(): App {
	return App.createConfigured__({ files: {} });
}

const summary: RepairSummary = {
	planId: 'plan-modal',
	title: 'Apply repair?',
	files: [
		{ path: 'notes/A.md', kind: 'append-link', beforeLines: 10, afterLines: 11, destructive: false },
		{ path: 'notes/B.md', kind: 'conflict-resolution', beforeLines: 20, afterLines: 18, destructive: true },
	],
	countsByKind: { 'append-link': 1, 'conflict-resolution': 1 },
};

function buttons(modal: RepairConfirmationModal): HTMLButtonElement[] {
	return Array.from(modal.contentEl.querySelectorAll('button'));
}

function buttonByText(modal: RepairConfirmationModal, text: string): HTMLButtonElement | undefined {
	return buttons(modal).find((button) => button.textContent === text);
}

describe('RepairConfirmationModal', () => {
	describe('confirm', () => {
		it('resolves the token only when Apply is clicked', async () => {
			const modal = new RepairConfirmationModal(createApp());
			const answer = modal.confirm(summary);
			buttonByText(modal, 'Apply')?.click();
			// Scalar assertion on purpose: vitest's multi-line object diff is not parseable TAP.
			const token = await answer;
			expect(token?.confirmedByUser).toBe(true);
			expect(token?.planId).toBe('plan-modal');
		});

		it('resolves null when Cancel is clicked, so the caller never hangs', async () => {
			const modal = new RepairConfirmationModal(createApp());
			const answer = modal.confirm(summary);
			buttonByText(modal, 'Cancel')?.click();
			await expect(answer).resolves.toBeNull();
		});

		it('resolves null when the modal is closed without a decision (Esc path)', async () => {
			const modal = new RepairConfirmationModal(createApp());
			const answer = modal.confirm(summary);
			modal.close();
			await expect(answer).resolves.toBeNull();
		});

		it('resolves null when the mock auto-closes before any click', async () => {
			const modal = new RepairConfirmationModal(createApp());
			const answer = modal.confirm(summary);
			await expect(answer).resolves.toBeNull();
		});

		it('returns the same promise on a second confirm (one-shot modal)', async () => {
			const modal = new RepairConfirmationModal(createApp());
			const first = modal.confirm(summary);
			const second = modal.confirm({ ...summary, title: 'Apply again?' });
			expect(second).toBe(first);
			buttonByText(modal, 'Apply')?.click();
			await expect(first).resolves.toEqual({ confirmedByUser: true, planId: 'plan-modal' });
		});
	});

	describe('rendering', () => {
		it('shows the title, one before/after row per file and a warning only on destructive rows', async () => {
			const modal = new RepairConfirmationModal(createApp());
			const answer = modal.confirm(summary);
			expect(modal.titleEl.textContent).toContain('Apply repair?');
			const rows = Array.from(modal.contentEl.querySelectorAll('.sgh-repair-summary-file'));
			expect(rows).toHaveLength(summary.files.length);
			expect(rows[0]?.textContent).toContain('notes/A.md');
			expect(rows[0]?.textContent).toContain('append-link');
			expect(rows[0]?.textContent).toContain('10');
			expect(rows[0]?.textContent).toContain('11');
			expect(rows[0]?.querySelector('.mod-warning')).toBeNull();
			expect(rows[1]?.textContent).toContain('notes/B.md');
			expect(rows[1]?.textContent).toContain('conflict-resolution');
			expect(rows[1]?.textContent).toContain('20');
			expect(rows[1]?.textContent).toContain('18');
			expect(rows[1]?.querySelector('.mod-warning')).not.toBeNull();
			modal.close();
			await answer;
		});

		it('shows a count per operation kind', async () => {
			const modal = new RepairConfirmationModal(createApp());
			const answer = modal.confirm(summary);
			const counts = modal.contentEl.querySelector('.sgh-repair-summary-counts')?.textContent ?? '';
			expect(counts).toContain('append-link: 1');
			expect(counts).toContain('conflict-resolution: 1');
			modal.close();
			await answer;
		});

		it('renders hostile note content as literal text, never as markup', async () => {
			const modal = new RepairConfirmationModal(createApp());
			const hostile: RepairSummary = {
				planId: 'plan-hostile',
				title: 'Apply <b>repair</b>?',
				files: [
					{
						path: '<img src=x onerror="alert(1)">',
						kind: '<script>alert(1)</script>',
						beforeLines: 1,
						afterLines: 2,
						destructive: true,
					},
				],
				countsByKind: { '<svg onload=alert(1)>': 1 },
			};
			const answer = modal.confirm(hostile);
			expect(modal.contentEl.querySelector('img')).toBeNull();
			expect(modal.contentEl.querySelector('script')).toBeNull();
			expect(modal.contentEl.querySelector('svg')).toBeNull();
			expect(modal.contentEl.textContent).toContain('<img src=x onerror="alert(1)">');
			expect(modal.contentEl.textContent).toContain('<script>alert(1)</script>');
			expect(modal.contentEl.textContent).toContain('<svg onload=alert(1)>');
			expect(modal.titleEl.textContent).toContain('<b>repair</b>');
			modal.close();
			await answer;
		});

		it('orders Cancel before Apply and styles Apply as destructive, not the deprecated warning', async () => {
			const modal = new RepairConfirmationModal(createApp());
			const answer = modal.confirm(summary);
			expect(buttons(modal).map((button) => button.textContent)).toEqual(['Cancel', 'Apply']);
			const apply = buttonByText(modal, 'Apply');
			expect(apply?.classList.contains('mod-destructive')).toBe(true);
			expect(apply?.classList.contains('mod-cta')).toBe(false);
			modal.close();
			await answer;
		});

		it('focuses Cancel by default', async () => {
			const modal = new RepairConfirmationModal(createApp());
			document.body.appendChild(modal.containerEl);
			const answer = modal.confirm(summary);
			expect(document.activeElement).toBe(buttonByText(modal, 'Cancel'));
			expect(document.activeElement).not.toBe(buttonByText(modal, 'Apply'));
			modal.close();
			await answer;
			modal.containerEl.remove();
		});
	});
});
