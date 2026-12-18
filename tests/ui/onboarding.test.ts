import { App, Plugin, Setting, type SettingDefinitionItem, type SettingGroup } from 'obsidian';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Onboarding from '../../src/ui/Onboarding.svelte';
import {
	OnboardingModal,
	persistOnboardingDecision,
	runFirstRunOnboarding,
	type OnboardingData,
	type OnboardingDecision,
	type OnboardingFinishPayload,
} from '../../src/ui/onboardingModal';
import { SemanticGraphHealerSettingTab, type SettingsProfilePreset } from '../../src/settings';
import { KeychainService } from '../../src/services/keychainService';
import { DEFAULT_SETTINGS, parseJsonSafe, settingsSchema, type PluginSettings } from '../../src/types';
import { createConfiguredApp, createManifest } from '../conftest';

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
		expect(rows[0]?.textContent).toContain('Datacore');
		expect(rows[0]?.textContent).toContain('not installed');
		expect(rows[0]?.textContent).toContain('advanced queries');
		expect(rows[0]?.textContent).not.toContain('datacore');
		expect(rows[1]?.textContent).toContain('Breadcrumbs');
		expect(rows[1]?.textContent).toContain('ready');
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

	it('preselects the current custom profile instead of silently falling back to balanced', () => {
		const { container, onFinish } = mountOnboarding({ initialProfile: 'custom' });
		clickByText(container, 'Next');
		expect(stepTitle(container)).toBe('Profile choice');
		const customRadio = container.querySelector<HTMLInputElement>('input[type="radio"][value="custom"]');
		expect(customRadio).not.toBeNull();
		expect(customRadio?.checked).toBe(true);
		const balancedRadio = container.querySelector<HTMLInputElement>('input[type="radio"][value="balanced"]');
		expect(balancedRadio?.checked).toBe(false);
		expect(container.textContent).toContain('Custom (current)');

		clickByText(container, 'Next');
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		expect(container.querySelector('.sgh-onboarding-summary-profile')?.textContent).toBe('custom');
		clickByText(container, 'Finish');
		expect(onFinish).toHaveBeenCalledTimes(1);
		// An unedited Finish carries the custom identity: no preset is applied.
		expect(onFinish.mock.calls[0]?.[0]?.profile).toBe('custom');
	});

	it('still lets a preset radio replace a preselected custom profile', () => {
		const { container, onFinish } = mountOnboarding({ initialProfile: 'custom' });
		clickByText(container, 'Next');
		container.querySelector<HTMLInputElement>('input[type="radio"][value="privacy"]')?.click();
		flushSync();
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		clickByText(container, 'Next');
		clickByText(container, 'Finish');
		expect(onFinish.mock.calls[0]?.[0]?.profile).toBe('privacy');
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
	it('persists a first-run finish as one atomic finish call', async () => {
		const log: string[] = [];
		await persistOnboardingDecision(
			{ decision: 'finished', profile: 'performance', exportFolder: 'Custom/Exports' },
			{
				finish: async (profile, folder, markCompleted) => {
					log.push(`finish:${profile}:${folder}:${String(markCompleted)}`);
				},
				completeOnboarding: async () => {
					log.push('complete');
				},
			},
			true,
		);
		expect(log).toEqual(['finish:performance:Custom/Exports:true']);
	});

	it('persists only completion for a first-run skip', async () => {
		const log: string[] = [];
		await persistOnboardingDecision(
			{ decision: 'skipped' },
			{
				finish: async () => {
					log.push('finish');
				},
				completeOnboarding: async () => {
					log.push('complete');
				},
			},
			true,
		);
		expect(log).toEqual(['complete']);
	});

	it('on a manual re-open finishes without marking completion', async () => {
		const finishedLog: string[] = [];
		await persistOnboardingDecision(
			{ decision: 'finished', profile: 'privacy', exportFolder: 'Reopen/Exports' },
			{
				finish: async (profile, folder, markCompleted) => {
					finishedLog.push(`finish:${profile}:${folder}:${String(markCompleted)}`);
				},
				completeOnboarding: async () => {
					finishedLog.push('complete');
				},
			},
			false,
		);
		expect(finishedLog).toEqual(['finish:privacy:Reopen/Exports:false']);

		const skippedLog: string[] = [];
		await persistOnboardingDecision(
			{ decision: 'skipped' },
			{
				finish: async () => {
					skippedLog.push('finish');
				},
				completeOnboarding: async () => {
					skippedLog.push('complete');
				},
			},
			false,
		);
		expect(skippedLog).toEqual([]);
	});
});

/** The mock Plugin subclass the settings tab tests build stand-ins from. */
class TestPlugin extends Plugin {}

function flattenDefinitions(items: SettingDefinitionItem[]): SettingDefinitionItem[] {
	return items.flatMap((item) => [
		item,
		...flattenDefinitions((item as { items?: SettingDefinitionItem[] }).items ?? []),
	]);
}

describe('first-run onboarding wiring', () => {
	it('opens the wizard only when the flag is false, after evaluation, and persists its decision', async () => {
		const order: string[] = [];
		const matrix = {
			state: 'missing',
			evaluate(): void {
				order.push('evaluate');
				this.state = 'api-ready';
			},
			records(): readonly { state: string }[] {
				return [{ state: this.state }];
			},
		};
		// The layout-ready composition: evaluate first, then the first-run gate reads records.
		matrix.evaluate();
		await runFirstRunOnboarding({
			onboardingCompleted: false,
			open: async () => {
				order.push(`open:${matrix.records()[0]?.state ?? ''}`);
				return { decision: 'skipped' } satisfies OnboardingDecision;
			},
			persist: async (decision) => {
				order.push(`persist:${decision.decision}`);
			},
			onError: () => {
				order.push('error');
			},
		});
		// Scalar assertion on purpose: vitest's multi-line array diff is not parseable TAP.
		expect(order.join(',')).toBe('evaluate,open:api-ready,persist:skipped');

		const closedOrder: string[] = [];
		await runFirstRunOnboarding({
			onboardingCompleted: true,
			open: async () => {
				closedOrder.push('open');
				return { decision: 'skipped' } satisfies OnboardingDecision;
			},
			persist: async () => {
				closedOrder.push('persist');
			},
			onError: () => {
				closedOrder.push('error');
			},
		});
		expect(closedOrder.join(',')).toBe('');
	});

	it('a throwing wizard open is caught and never blocks the caller', async () => {
		const log: string[] = [];
		await runFirstRunOnboarding({
			onboardingCompleted: false,
			open: () => {
				throw new Error('wizard boom');
			},
			persist: async () => {
				log.push('persist');
			},
			onError: (error) => {
				log.push(error instanceof Error ? error.message : String(error));
			},
		});
		log.push('after');
		expect(log).toEqual(['wizard boom', 'after']);
	});

	it('carries the edited export folder from the real wizard into the persistence handler', async () => {
		const modal = new OnboardingModal(
			App.createConfigured__({ files: {} }),
			wizardData({ initialProfile: 'balanced', exportFolder: 'Start' }),
		);
		document.body.appendChild(modal.containerEl);
		cleanups.push(() => modal.containerEl.remove());
		const answer = modal.openOnboarding();
		flushSync();
		clickByText(modal.contentEl, 'Next');
		clickByText(modal.contentEl, 'Next');
		clickByText(modal.contentEl, 'Next');
		const input = modal.contentEl.querySelector<HTMLInputElement>('.sgh-onboarding-export-folder-input');
		expect(input?.value).toBe('Start');
		if (input) {
			input.value = 'Edited/Folder';
			input.dispatchEvent(new Event('input', { bubbles: true }));
			flushSync();
		}
		clickByText(modal.contentEl, 'Next');
		clickByText(modal.contentEl, 'Finish');
		const decision = await answer;
		expect(decision.decision).toBe('finished');

		const log: string[] = [];
		await persistOnboardingDecision(
			decision,
			{
				finish: async (profile, folder, markCompleted) => {
					log.push(`finish:${profile}:${folder}:${String(markCompleted)}`);
				},
				completeOnboarding: async () => {
					log.push('complete');
				},
			},
			true,
		);
		expect(log).toEqual(['finish:balanced:Edited/Folder:true']);
	});

	it('exposes a settings re-open row that constructs the wizard through the injected opener', () => {
		const app = createConfiguredApp();
		const plugin = new TestPlugin(app, createManifest());
		plugin.settings = parseJsonSafe({}, settingsSchema, DEFAULT_SETTINGS);
		const keychain = new KeychainService(app, {
			read: () => plugin.settings as PluginSettings,
			write: (next) => {
				plugin.settings = next;
				return plugin.saveData(next);
			},
		});
		const opener = vi.fn<() => void>();
		const tab = new SemanticGraphHealerSettingTab(app, plugin, keychain, () => 42, opener);
		tab.plugin = plugin;
		const row = flattenDefinitions(tab.getSettingDefinitions()).find(
			(item) => 'name' in item && item.name === 'Onboarding wizard',
		);
		expect(row).toBeDefined();
		const render = row && 'render' in row ? row.render : undefined;
		expect(render).toBeTypeOf('function');
		if (!render) return;
		const setting = new Setting(document.body.createDiv());
		cleanups.push(() => setting.settingEl.remove());
		render(setting, {} as SettingGroup);
		setting.controlEl.querySelector('button')?.click();
		expect(opener).toHaveBeenCalledTimes(1);
	});
});
