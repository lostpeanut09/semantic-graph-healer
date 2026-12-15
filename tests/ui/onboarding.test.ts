import { App } from 'obsidian';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Onboarding from '../../src/ui/Onboarding.svelte';
import {
	OnboardingModal,
	persistOnboardingDecision,
	type OnboardingData,
	type OnboardingFinishPayload,
} from '../../src/ui/onboardingModal';
import type { SettingsProfilePreset } from '../../src/settings';

/**
 * Onboarding wizard (VIW-16): five steps rendered from injected data only -
 * CapabilityMatrix records verbatim with the injected missingLabels() wording,
 * preset radios, and an export-folder field carried into the finished payload.
 * The Modal host settles its decision promise exactly once (Finish, Skip, or
 * the Esc/backdrop close path) and never persists anything itself.
 */

const records: OnboardingData['records'] = [
	{ id: 'datacore', state: 'missing', name: 'Datacore', featureLabel: 'advanced queries' },
	{ id: 'breadcrumbs', state: 'api-ready', name: 'Breadcrumbs', featureLabel: 'hierarchy view' },
];
const missingLabels = ['Install datacore to enable advanced queries'];

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

function buttonByText(root: HTMLElement, text: string): HTMLButtonElement | undefined {
	return Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
		(button) => button.textContent?.trim() === text,
	);
}

function clickByText(root: HTMLElement, text: string): void {
	buttonByText(root, text)?.click();
	flushSync();
}

function stepTitle(root: HTMLElement): string {
	return root.querySelector('.sgh-onboarding-step-title')?.textContent?.trim() ?? '';
}

interface ComponentMount {
	container: HTMLElement;
	onFinish: ReturnType<typeof vi.fn<(payload: OnboardingFinishPayload) => void>>;
	onSkip: ReturnType<typeof vi.fn<() => void>>;
}

function mountOnboarding(overrides: Partial<OnboardingData> = {}): ComponentMount {
	const container = createDiv();
	document.body.appendChild(container);
	const onFinish = vi.fn<(payload: OnboardingFinishPayload) => void>();
	const onSkip = vi.fn<() => void>();
	const component = mount(Onboarding, {
		target: container,
		props: {
			records,
			missingLabels,
			initialProfile: 'balanced',
			exportFolder: '',
			onFinish,
			onSkip,
			...overrides,
		},
	});
	flushSync();
	cleanups.push(() => {
		void unmount(component);
		container.remove();
	});
	return { container, onFinish, onSkip };
}

function wizardData(overrides: Partial<OnboardingData> = {}): OnboardingData {
	return {
		records,
		missingLabels,
		initialProfile: 'balanced',
		exportFolder: '',
		...overrides,
	};
}

describe('onboarding wizard component', () => {
	it('renders the five steps in order navigable by Next and Back', () => {
		const { container } = mountOnboarding();
		const seen: string[] = [stepTitle(container)];
		for (let i = 0; i < 4; i += 1) {
			clickByText(container, 'Next');
			seen.push(stepTitle(container));
		}
		expect(seen).toEqual(['Welcome', 'Profile choice', 'Optional dependencies', 'Export folder', 'Finish']);
		clickByText(container, 'Back');
		expect(stepTitle(container)).toBe('Export folder');
		clickByText(container, 'Back');
		expect(stepTitle(container)).toBe('Optional dependencies');
	});

	it('renders dependency rows verbatim with missing wording and never blocks on missing dependencies', () => {
		const { container } = mountOnboarding();
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		expect(stepTitle(container)).toBe('Optional dependencies');
		const rows = Array.from(container.querySelectorAll('.sgh-onboarding-dependency'));
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toContain('datacore');
		expect(rows[0]?.textContent).toContain('Datacore');
		expect(rows[0]?.textContent).toContain('missing');
		expect(rows[0]?.textContent).toContain('advanced queries');
		expect(rows[1]?.textContent).toContain('breadcrumbs');
		expect(rows[1]?.textContent).toContain('api-ready');
		expect(rows[1]?.textContent).toContain('hierarchy view');
		const missing = container.querySelector('.sgh-onboarding-missing')?.textContent ?? '';
		expect(missing).toContain('Install datacore to enable advanced queries');
		// Missing dependencies never block: Next stays enabled with a missing record present.
		expect(buttonByText(container, 'Next')?.disabled).toBe(false);
	});

	it('finish settles with the chosen profile defaulting to the injected initial profile', () => {
		const { container, onFinish } = mountOnboarding({ initialProfile: 'privacy' });
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		expect(stepTitle(container)).toBe('Finish');
		clickByText(container, 'Finish');
		expect(onFinish).toHaveBeenCalledTimes(1);
		const payload = onFinish.mock.calls[0]?.[0];
		expect(payload?.profile).toBe<SettingsProfilePreset>('privacy');
	});

	it('finish carries a newly picked preset radio instead of the initial profile', () => {
		const { container, onFinish } = mountOnboarding({ initialProfile: 'balanced' });
		clickByText(container, 'Next');
		expect(stepTitle(container)).toBe('Profile choice');
		const radio = container.querySelector<HTMLInputElement>('input[type="radio"][value="performance"]');
		expect(radio).not.toBeNull();
		radio?.click();
		flushSync();
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		clickByText(container, 'Finish');
		expect(onFinish).toHaveBeenCalledTimes(1);
		expect(onFinish.mock.calls[0]?.[0]?.profile).toBe('performance');
		// A second Finish click is a no-op in the component.
		clickByText(container, 'Finish');
		expect(onFinish).toHaveBeenCalledTimes(1);
	});

	it('skip settles exactly once with no finished payload', () => {
		const { container, onFinish, onSkip } = mountOnboarding();
		clickByText(container, 'Skip');
		clickByText(container, 'Skip');
		expect(onSkip).toHaveBeenCalledTimes(1);
		expect(onFinish).not.toHaveBeenCalled();
	});

	it('shows the injected export folder and carries edits into the finished payload', () => {
		const { container, onFinish } = mountOnboarding({ exportFolder: 'Exports/2026' });
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		expect(stepTitle(container)).toBe('Export folder');
		const input = container.querySelector<HTMLInputElement>('.sgh-onboarding-export-folder-input');
		expect(input?.value).toBe('Exports/2026');
		if (input) {
			input.value = 'Custom/Exports';
			input.dispatchEvent(new Event('input', { bubbles: true }));
			flushSync();
		}
		clickByText(container, 'Next');
		clickByText(container, 'Finish');
		expect(onFinish.mock.calls[0]?.[0]?.exportFolder).toBe('Custom/Exports');
	});

	it('shows the plugin-owned default folder when the injected value is empty', () => {
		const { container } = mountOnboarding({ exportFolder: '' });
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		const input = container.querySelector<HTMLInputElement>('.sgh-onboarding-export-folder-input');
		expect(input?.value).toBe('Semantic Graph Healer/exports');
	});

	it('renders hostile capability strings as literal text', () => {
		const hostile = '<img src=x onerror=alert(1)>';
		const { container } = mountOnboarding({
			records: [{ id: hostile, state: hostile, name: hostile, featureLabel: hostile }],
			missingLabels: [hostile],
		});
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		expect(container.textContent).toContain(hostile);
		expect(container.querySelector('img')).toBeNull();
		expect(container.querySelector('script')).toBeNull();
	});
});

describe('onboarding modal host', () => {
	it('focuses the primary action on open', async () => {
		const modal = new OnboardingModal(App.createConfigured__({ files: {} }), wizardData());
		document.body.appendChild(modal.containerEl);
		cleanups.push(() => modal.containerEl.remove());
		const answer = modal.openOnboarding();
		flushSync();
		const primary = modal.contentEl.querySelector<HTMLButtonElement>('.sgh-onboarding-primary');
		expect(primary?.textContent?.trim()).toBe('Next');
		expect(document.activeElement).toBe(primary);
		modal.close();
		await answer;
	});

	it('settles exactly once with the finished payload and ignores a second close', async () => {
		const modal = new OnboardingModal(
			App.createConfigured__({ files: {} }),
			wizardData({ initialProfile: 'privacy', exportFolder: 'Exports/keep' }),
		);
		document.body.appendChild(modal.containerEl);
		cleanups.push(() => modal.containerEl.remove());
		const answer = modal.openOnboarding();
		flushSync();
		clickByText(modal.contentEl, 'Next');
		clickByText(modal.contentEl, 'Next');
		clickByText(modal.contentEl, 'Next');
		clickByText(modal.contentEl, 'Next');
		clickByText(modal.contentEl, 'Finish');
		modal.close();
		const decision = await answer;
		expect(decision.decision).toBe('finished');
		if (decision.decision === 'finished') {
			expect(decision.profile).toBe('privacy');
			expect(decision.exportFolder).toBe('Exports/keep');
		}
	});

	it('settles as skipped on Skip and settles as skipped on the Esc close path, exactly once each', async () => {
		const skipped = new OnboardingModal(App.createConfigured__({ files: {} }), wizardData());
		document.body.appendChild(skipped.containerEl);
		cleanups.push(() => skipped.containerEl.remove());
		const skipAnswer = skipped.openOnboarding();
		flushSync();
		clickByText(skipped.contentEl, 'Skip');
		skipped.close();
		await expect(skipAnswer).resolves.toEqual({ decision: 'skipped' });

		const escaped = new OnboardingModal(App.createConfigured__({ files: {} }), wizardData());
		document.body.appendChild(escaped.containerEl);
		cleanups.push(() => escaped.containerEl.remove());
		const escAnswer = escaped.openOnboarding();
		flushSync();
		escaped.close();
		escaped.close();
		await expect(escAnswer).resolves.toEqual({ decision: 'skipped' });
	});
});

describe('persistOnboardingDecision', () => {
	it('persists a first-run finish in apply, folder, complete order', async () => {
		const log: string[] = [];
		await persistOnboardingDecision(
			{ decision: 'finished', profile: 'performance', exportFolder: 'Custom/Exports' },
			{
				applyProfile: async (profile) => {
					log.push(`apply:${profile}`);
				},
				setExportFolder: async (folder) => {
					log.push(`folder:${folder}`);
				},
				completeOnboarding: async () => {
					log.push('complete');
				},
			},
			true,
		);
		expect(log).toEqual(['apply:performance', 'folder:Custom/Exports', 'complete']);
	});

	it('persists only completion for a first-run skip', async () => {
		const log: string[] = [];
		await persistOnboardingDecision(
			{ decision: 'skipped' },
			{
				applyProfile: async () => {
					log.push('apply');
				},
				setExportFolder: async () => {
					log.push('folder');
				},
				completeOnboarding: async () => {
					log.push('complete');
				},
			},
			true,
		);
		expect(log).toEqual(['complete']);
	});
});
