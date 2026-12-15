import { Plugin } from 'obsidian';
import { describe, it, expect, vi } from 'vitest';
import { DEFAULT_SETTINGS, parseJsonSafe, settingsSchema, type PluginSettings } from '../../src/types';
import {
	SemanticGraphHealerSettingTab,
	applyOnboardingFinish,
	applySettingsProfile,
	markOnboardingCompleted,
	setProfileExportFolder,
} from '../../src/settings';
import { KeychainService } from '../../src/services/keychainService';
import { createConfiguredApp, createManifest } from '../conftest';

const parse = (input: unknown) => parseJsonSafe(input, settingsSchema, DEFAULT_SETTINGS);

const expectBalancedProfile = (profile: unknown) => {
	expect(profile).toBeDefined();
	expect(profile).toMatchObject({
		active: 'balanced',
		onboardingCompleted: false,
		exportFolder: '',
	});
	expect((profile as { overrides: unknown }).overrides).toEqual([]);
};

describe('profile schema section', () => {
	it('parses an old data.json with no profile section to balanced defaults', () => {
		const result = parse({ ai: {}, diagnostics: {}, thresholds: {}, repair: {} });
		expectBalancedProfile(result.profile);
	});

	it('falls back per leaf for garbage profile leaves without throwing', () => {
		const result = parse({
			profile: { active: 'loud', overrides: 'x', onboardingCompleted: 'yes', exportFolder: 42 },
		});
		expectBalancedProfile(result.profile);
	});

	it('round-trips a fully populated profile section unchanged', () => {
		const populated = {
			active: 'custom',
			overrides: ['worker-threshold', 'ai-provider'],
			onboardingCompleted: true,
			exportFolder: 'Reports/exports',
		};
		const result = parse({ profile: populated });
		expect(result.profile).toBeDefined();
		expect(result.profile).toMatchObject(populated);
		expect(result.profile.overrides).toEqual(['worker-threshold', 'ai-provider']);
	});

	it('arms the balanced profile defaults in DEFAULT_SETTINGS', () => {
		expectBalancedProfile(DEFAULT_SETTINGS.profile);
		expectBalancedProfile(parse({}).profile);
	});
});

type PresetId = 'balanced' | 'privacy' | 'performance';

interface FakeDeps {
	settings: PluginSettings;
	raw: unknown;
	saves: unknown[];
	loadData(): Promise<unknown>;
	saveData(data: unknown): Promise<void>;
}

const applyProfile = async (deps: FakeDeps, preset: PresetId) => {
	await applySettingsProfile(deps, preset);
};

const makeDeps = (raw: unknown): FakeDeps => {
	const deps: FakeDeps = {
		settings: parseJsonSafe(raw, settingsSchema, DEFAULT_SETTINGS),
		raw,
		saves: [],
		loadData: async () => deps.raw,
		saveData: async (data) => {
			deps.saves.push(structuredClone(data));
			deps.raw = data;
		},
	};
	return deps;
};

/** A fully non-default starting point so preset diffs are visible leaf by leaf. */
const richRaw = () =>
	structuredClone({
		ai: {
			enabled: true,
			provider: 'ollama',
			endpoint: 'http://x:1',
			model: 'm',
			apiKeySecretId: 'k1',
			fallbackKeys: {},
			fallbackSeed: null,
		},
		diagnostics: { autoRunOnOpen: false, minScoreThreshold: 0.7 },
		thresholds: { minLinkDensity: 0.2, maxOrphanLinks: 9, workerThreshold: 3000, maxBatchSize: 250, persistIndex: false },
		repair: {
			ignoredPairs: [{ pair: 'a.md|b.md', addedAt: 5 }],
			learnedWeights: { 'create-moc': 1.2 },
			tagPropagation: { threshold: 0.5, exclusions: ['draft'] },
		},
		profile: {
			active: 'balanced',
			overrides: ['worker-threshold'],
			onboardingCompleted: true,
			exportFolder: 'Reports',
		},
	});

type RawSettings = ReturnType<typeof richRaw>;

const savedRaw = (deps: FakeDeps) => deps.saves[deps.saves.length - 1] as RawSettings;

describe('settings profile presets', () => {
	it('applies privacy as exactly the AI kill-switch leaves plus profile identity in one save', async () => {
		const deps = makeDeps(richRaw());
		await applyProfile(deps, 'privacy');
		expect(deps.saves).toHaveLength(1);
		const saved = savedRaw(deps);
		expect(saved.ai.enabled).toBe(false);
		expect(saved.ai.provider).toBe('disabled');
		// No other leaf moves: the whole rest of the saved object is the pre-apply object.
		expect(saved.ai.endpoint).toBe('http://x:1');
		expect(saved.ai.model).toBe('m');
		expect(saved.ai.apiKeySecretId).toBe('k1');
		expect(saved.thresholds).toEqual(richRaw().thresholds);
		expect(saved.repair).toEqual(richRaw().repair);
		expect(saved.diagnostics).toEqual(richRaw().diagnostics);
		expect(saved.profile.active).toBe('privacy');
		expect(saved.profile.overrides).toEqual([]);
		expect(saved.profile.onboardingCompleted).toBe(true);
		expect(saved.profile.exportFolder).toBe('Reports');
		expect(deps.settings.profile.active).toBe('privacy');
		expect(deps.settings.ai.enabled).toBe(false);
	});

	it('applies performance to the two threshold leaves and balanced back to the schema defaults', async () => {
		const perf = makeDeps(richRaw());
		await applyProfile(perf, 'performance');
		expect(perf.saves).toHaveLength(1);
		const perfSaved = savedRaw(perf);
		expect(perfSaved.thresholds.workerThreshold).toBe(500);
		expect(perfSaved.thresholds.maxBatchSize).toBe(1000);
		// Untouched by performance: persist, tag tuning, and every AI leaf stay as they were.
		expect(perfSaved.thresholds.persistIndex).toBe(false);
		expect(perfSaved.repair.tagPropagation).toEqual({ threshold: 0.5, exclusions: ['draft'] });
		expect(perfSaved.ai.enabled).toBe(true);
		expect(perfSaved.ai.provider).toBe('ollama');
		expect(perfSaved.profile.active).toBe('performance');
		expect(perfSaved.profile.overrides).toEqual([]);
		expect(perfSaved.thresholds.minLinkDensity).toBe(0.2);
		expect(perfSaved.thresholds.maxOrphanLinks).toBe(9);

		const balanced = makeDeps(richRaw());
		await applyProfile(balanced, 'balanced');
		expect(balanced.saves).toHaveLength(1);
		const balancedSaved = savedRaw(balanced);
		expect(balancedSaved.thresholds.workerThreshold).toBe(2000);
		expect(balancedSaved.thresholds.maxBatchSize).toBe(500);
		expect(balancedSaved.thresholds.persistIndex).toBe(true);
		expect(balancedSaved.repair.tagPropagation).toEqual({
			threshold: 0.8,
			exclusions: ['moc', 'index', 'dashboard'],
		});
		expect(balancedSaved.ai.enabled).toBe(false);
		expect(balancedSaved.ai.provider).toBe('disabled');
		expect(balancedSaved.profile.active).toBe('balanced');
		expect(balancedSaved.profile.overrides).toEqual([]);
		// Balanced restores defaults only over its matrix leaves.
		expect(balancedSaved.thresholds.minLinkDensity).toBe(0.2);
		expect(balancedSaved.diagnostics).toEqual(richRaw().diagnostics);
	});

	it('never writes secrets, endpoint/model, ignore pairs, learned weights, export folder, or the onboarding flag', async () => {
		for (const preset of ['balanced', 'privacy', 'performance'] as const) {
			const deps = makeDeps(richRaw());
			await applyProfile(deps, preset);
			expect(deps.saves).toHaveLength(1);
			const saved = savedRaw(deps);
			expect(saved.ai.apiKeySecretId).toBe('k1');
			expect(saved.ai.endpoint).toBe('http://x:1');
			expect(saved.ai.model).toBe('m');
			expect(saved.repair.ignoredPairs).toEqual([{ pair: 'a.md|b.md', addedAt: 5 }]);
			expect(saved.repair.learnedWeights).toEqual({ 'create-moc': 1.2 });
			expect(saved.profile.exportFolder).toBe('Reports');
			expect(saved.profile.onboardingCompleted).toBe(true);
		}
	});

	it('marks onboarding completed through exactly the flag leaf in one save', async () => {
		const deps = makeDeps({ ...richRaw(), profile: { ...richRaw().profile, onboardingCompleted: false } });
		await markOnboardingCompleted(deps, true);
		expect(deps.saves).toHaveLength(1);
		const saved = savedRaw(deps);
		expect(saved.profile.onboardingCompleted).toBe(true);
		expect(saved.profile.active).toBe('balanced');
		expect(saved.profile.overrides).toEqual(['worker-threshold']);
		expect(saved.profile.exportFolder).toBe('Reports');
		expect(saved.ai).toEqual(richRaw().ai);
		expect(saved.thresholds).toEqual(richRaw().thresholds);
		expect(saved.repair).toEqual(richRaw().repair);
		expect(deps.settings.profile.onboardingCompleted).toBe(true);
	});

	it('persists only the export folder leaf and tolerates the already-stored value', async () => {
		const deps = makeDeps(richRaw());
		await setProfileExportFolder(deps, 'Reports/exports');
		expect(deps.saves).toHaveLength(1);
		const saved = savedRaw(deps);
		expect(saved.profile.exportFolder).toBe('Reports/exports');
		expect(saved.profile.active).toBe('balanced');
		expect(saved.profile.overrides).toEqual(['worker-threshold']);
		expect(saved.profile.onboardingCompleted).toBe(true);
		expect(saved.ai).toEqual(richRaw().ai);
		expect(saved.thresholds).toEqual(richRaw().thresholds);
		expect(saved.repair).toEqual(richRaw().repair);
		await setProfileExportFolder(deps, 'Reports/exports');
		expect(deps.saves).toHaveLength(2);
		expect(savedRaw(deps).profile.exportFolder).toBe('Reports/exports');
	});
});

/** The mock's Plugin subclass seam, mirroring tests/settings.test.ts. */
class TestPlugin extends Plugin {}

type DataPlugin = Plugin & { data__: unknown };

const makeTab = (data: unknown) => {
	const app = createConfiguredApp();
	const plugin = new TestPlugin(app, createManifest()) as DataPlugin;
	plugin.data__ = data;
	plugin.settings = parseJsonSafe(data, settingsSchema, DEFAULT_SETTINGS);
	const keychain = new KeychainService(app, {
		read: () => plugin.settings as PluginSettings,
		write: (next) => {
			plugin.settings = next;
			return plugin.saveData(next);
		},
	});
	const tab = new SemanticGraphHealerSettingTab(app, plugin, keychain, () => 42);
	tab.plugin = plugin;
	return { app, plugin, tab, keychain };
};

describe('profile override tracking through the settings tab', () => {
	it('flips to custom and records each profiled key exactly once, sparing non-profiled keys', async () => {
		const start = { ...richRaw(), profile: { ...richRaw().profile, active: 'performance', overrides: [] } };
		const { plugin, tab } = makeTab(start);
		// Non-profiled writes never flip the active profile or record overrides.
		await tab.setControlValue('ai-model', 'm2');
		await tab.setControlValue('ai-secret', 'k2');
		let settings = plugin.settings as PluginSettings;
		expect(settings.profile.active).toBe('performance');
		expect(settings.profile.overrides).toEqual([]);

		await tab.setControlValue('worker-threshold', 700);
		settings = plugin.settings as PluginSettings;
		expect(settings.profile.active).toBe('custom');
		expect(settings.profile.overrides).toEqual(['worker-threshold']);

		// A repeat edit of the same key does not duplicate the override.
		await tab.setControlValue('worker-threshold', 800);
		settings = plugin.settings as PluginSettings;
		expect(settings.profile.overrides).toEqual(['worker-threshold']);

		await tab.setControlValue('max-batch-size', 900);
		await tab.setControlValue('ai-provider', 'openai');
		settings = plugin.settings as PluginSettings;
		expect(settings.profile.active).toBe('custom');
		expect(settings.profile.overrides).toEqual(['worker-threshold', 'max-batch-size', 'ai-provider']);
		expect(settings.thresholds.workerThreshold).toBe(800);
		expect(settings.thresholds.maxBatchSize).toBe(900);
	});

	it('resets overrides when a preset is re-applied through the profile dropdown', async () => {
		const { plugin, tab } = makeTab(richRaw());
		await tab.setControlValue('worker-threshold', 700);
		expect((plugin.settings as PluginSettings).profile.active).toBe('custom');

		await tab.setControlValue('profile-active', 'privacy');
		const settings = plugin.settings as PluginSettings;
		expect(settings.profile.active).toBe('privacy');
		expect(settings.profile.overrides).toEqual([]);
		expect(settings.ai.enabled).toBe(false);
		expect(settings.ai.provider).toBe('disabled');
		// The manual threshold survives the privacy preset, which writes no threshold leaves.
		expect(settings.thresholds.workerThreshold).toBe(700);
	});

	it('writes a custom profile selection without touching preset leaves', async () => {
		const { plugin, tab } = makeTab(richRaw());
		const save = vi.spyOn(plugin, 'saveData');
		await tab.setControlValue('profile-active', 'custom');
		expect(save).toHaveBeenCalledTimes(1);
		const settings = plugin.settings as PluginSettings;
		expect(settings.profile.active).toBe('custom');
		expect(settings.thresholds.workerThreshold).toBe(3000);
		expect(settings.ai.enabled).toBe(true);
	});
});

describe('concurrent settings saves', () => {
	it('serializes overlapping load-merge-save cycles so neither update is lost', async () => {
		const deps = makeDeps(richRaw());
		// Each load snapshots the raw store at call time, then yields: without
		// serialization both cycles merge over the same stale snapshot and the
		// second save silently resurrects the first edit.
		deps.loadData = async () => {
			const snapshot = structuredClone(deps.raw);
			await new Promise((resolve) => window.setTimeout(resolve, 10));
			return snapshot;
		};
		const folderSave = setProfileExportFolder(deps, 'Reports/concurrent');
		const doneSave = markOnboardingCompleted(deps, false);
		await Promise.all([folderSave, doneSave]);
		const raw = deps.raw as RawSettings;
		expect(raw.profile.exportFolder).toBe('Reports/concurrent');
		expect(raw.profile.onboardingCompleted).toBe(false);
		expect(deps.settings.profile.exportFolder).toBe('Reports/concurrent');
		expect(deps.settings.profile.onboardingCompleted).toBe(false);
	});
});

describe('onboarding finish persistence', () => {
	it('lands preset, export folder and completion in ONE save', async () => {
		const raw = richRaw();
		raw.profile.onboardingCompleted = false;
		raw.profile.exportFolder = 'Old';
		const deps = makeDeps(raw);
		await applyOnboardingFinish(deps, 'privacy', 'Reports/finish', true);
		expect(deps.saves).toHaveLength(1);
		const saved = deps.saves[0] as RawSettings;
		expect(saved.ai.enabled).toBe(false);
		expect(saved.ai.provider).toBe('disabled');
		expect(saved.profile.active).toBe('privacy');
		expect(saved.profile.overrides).toEqual([]);
		expect(saved.profile.exportFolder).toBe('Reports/finish');
		expect(saved.profile.onboardingCompleted).toBe(true);
	});

	it('writes nothing when the single finish save fails', async () => {
		const deps = makeDeps(richRaw());
		const before = structuredClone(deps.raw);
		deps.saveData = async () => {
			throw new Error('disk full');
		};
		await expect(applyOnboardingFinish(deps, 'privacy', 'Reports/finish', true)).rejects.toThrow('disk full');
		expect(deps.raw).toEqual(before);
	});
});
