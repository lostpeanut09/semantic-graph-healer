import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
	Plugin,
	Notice,
	SecretComponent,
	Setting,
	type SettingDefinitionItem,
	type SettingGroup,
} from 'obsidian';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { SemanticGraphHealerSettingTab, applySettingsProfile, type SettingsProfileDeps } from '../src/settings';
import { MAX_BATCH_SIZE, SMALL_VAULT_CUTOFF } from '../src/core/index/thresholds';
import { IGNORE_MAX_PAIRS, isIgnored } from '../src/core/repair/ignore';
import { DashboardStore, IGNORE_LIST_CHANGED_EVENT } from '../src/ui/dashboardStore.svelte';
import { makeDetectionReport, makeFinding } from './automation/fixtures';
import { AI_PROVIDER_KEY_ID, KeychainService } from '../src/services/keychainService';
import { AI_PROVIDERS, DEFAULT_SETTINGS, parseJsonSafe, settingsSchema, type PluginSettings } from '../src/types';
import { createConfiguredApp, createManifest } from './conftest';
import { DEFAULT_TAG_PROPAGATION } from '../src/core/repair/planner';

/** The mock's constructor hook, the only seam a Notice assertion can spy on. */
type NoticeHook = { constructor__(message: DocumentFragment | string, duration?: number): void };

const parse = (input: unknown) => parseJsonSafe(input, settingsSchema, DEFAULT_SETTINGS);

describe('parseJsonSafe / settingsSchema', () => {
	describe('fallbacks for non-object input', () => {
		it('returns DEFAULT_SETTINGS for null', () => {
			expect(parse(null)).toEqual(DEFAULT_SETTINGS);
		});

		it('returns DEFAULT_SETTINGS for undefined', () => {
			expect(parse(undefined)).toEqual(DEFAULT_SETTINGS);
		});

		it('returns DEFAULT_SETTINGS for a string', () => {
			expect(parse('not-an-object')).toEqual(DEFAULT_SETTINGS);
		});

		it('returns DEFAULT_SETTINGS for an array', () => {
			expect(parse([1, 2, 3])).toEqual(DEFAULT_SETTINGS);
		});

		it('returns DEFAULT_SETTINGS for a number', () => {
			expect(parse(42)).toEqual(DEFAULT_SETTINGS);
		});
	});

	describe('deep fallback when fields are missing', () => {
		it('returns DEFAULT_SETTINGS for an empty object', () => {
			expect(parse({})).toEqual(DEFAULT_SETTINGS);
		});

		it('fills the ai section from per-leaf defaults', () => {
			expect(parse({ diagnostics: {}, thresholds: {} }).ai).toEqual(DEFAULT_SETTINGS.ai);
		});

		it('fills the diagnostics section from per-leaf defaults', () => {
			expect(parse({ ai: {}, thresholds: {} }).diagnostics).toEqual(DEFAULT_SETTINGS.diagnostics);
		});

		it('fills the thresholds section from per-leaf defaults', () => {
			expect(parse({ ai: {}, diagnostics: {} }).thresholds).toEqual(DEFAULT_SETTINGS.thresholds);
		});
	});

	describe('section-level recovery (WR-05)', () => {
		it('keeps the other sections when one section is not an object', () => {
			const result = parse({ ai: null, diagnostics: { autoRunOnOpen: false }, thresholds: { maxOrphanLinks: 9 } });
			expect(result.ai).toEqual(DEFAULT_SETTINGS.ai);
			expect(result.diagnostics.autoRunOnOpen).toBe(false);
			expect(result.thresholds.maxOrphanLinks).toBe(9);
		});

		it('normalizes a string ai section and an array diagnostics section', () => {
			const result = parse({ ai: 'x', diagnostics: [1], thresholds: { maxOrphanLinks: 9 } });
			expect(result.ai).toEqual(DEFAULT_SETTINGS.ai);
			expect(result.diagnostics).toEqual(DEFAULT_SETTINGS.diagnostics);
			expect(result.thresholds.maxOrphanLinks).toBe(9);
		});
	});

	describe('provider validation', () => {
		it.each(AI_PROVIDERS)('accepts valid provider: %s', (provider) => {
			expect(parse({ ai: { provider }, diagnostics: {}, thresholds: {} }).ai.provider).toBe(provider);
		});

		it('falls back to disabled for unknown provider', () => {
			expect(parse({ ai: { provider: 'claude' }, diagnostics: {}, thresholds: {} }).ai.provider).toBe('disabled');
		});

		it('falls back to disabled for provider that is not a string', () => {
			expect(parse({ ai: { provider: 42 }, diagnostics: {}, thresholds: {} }).ai.provider).toBe(DEFAULT_SETTINGS.ai.provider);
		});
	});

	describe('field-level fallback', () => {
		it('preserves a valid endpoint string', () => {
			expect(parse({ ai: { endpoint: 'http://localhost:8080' }, diagnostics: {}, thresholds: {} }).ai.endpoint).toBe('http://localhost:8080');
		});

		it('falls back when endpoint is not a string', () => {
			expect(parse({ ai: { endpoint: 123 }, diagnostics: {}, thresholds: {} }).ai.endpoint).toBe(DEFAULT_SETTINGS.ai.endpoint);
		});

		it('preserves a valid model string', () => {
			expect(parse({ ai: { model: 'gpt-4' }, diagnostics: {}, thresholds: {} }).ai.model).toBe('gpt-4');
		});

		it('falls back when model is not a string', () => {
			expect(parse({ ai: { model: true }, diagnostics: {}, thresholds: {} }).ai.model).toBe(DEFAULT_SETTINGS.ai.model);
		});

		it('defaults apiKeySecretId to an empty string', () => {
			expect(DEFAULT_SETTINGS.ai.apiKeySecretId).toBe('');
			expect(parse({ ai: {}, diagnostics: {}, thresholds: {} }).ai.apiKeySecretId).toBe('');
		});
	});

	describe('diagnostics validation', () => {
		it('preserves a valid minScoreThreshold number', () => {
			expect(parse({ ai: {}, diagnostics: { minScoreThreshold: 0.7 }, thresholds: {} }).diagnostics.minScoreThreshold).toBe(0.7);
		});

		it('falls back to default for NaN minScoreThreshold', () => {
			expect(parse({ ai: {}, diagnostics: { minScoreThreshold: NaN }, thresholds: {} }).diagnostics.minScoreThreshold).toBe(DEFAULT_SETTINGS.diagnostics.minScoreThreshold);
		});

		it('falls back to default for non-number minScoreThreshold', () => {
			expect(parse({ ai: {}, diagnostics: { minScoreThreshold: 'high' }, thresholds: {} }).diagnostics.minScoreThreshold).toBe(DEFAULT_SETTINGS.diagnostics.minScoreThreshold);
		});

		it('preserves a valid autoRunOnOpen boolean', () => {
			expect(parse({ ai: {}, diagnostics: { autoRunOnOpen: false }, thresholds: {} }).diagnostics.autoRunOnOpen).toBe(false);
		});

		it('falls back to default for non-boolean autoRunOnOpen', () => {
			expect(parse({ ai: {}, diagnostics: { autoRunOnOpen: 'yes' }, thresholds: {} }).diagnostics.autoRunOnOpen).toBe(DEFAULT_SETTINGS.diagnostics.autoRunOnOpen);
		});
	});

	describe('thresholds validation', () => {
		it('preserves a valid minLinkDensity number', () => {
			expect(parse({ ai: {}, diagnostics: {}, thresholds: { minLinkDensity: 0.05 } }).thresholds.minLinkDensity).toBe(0.05);
		});

		it('falls back to default for NaN minLinkDensity', () => {
			expect(parse({ ai: {}, diagnostics: {}, thresholds: { minLinkDensity: NaN } }).thresholds.minLinkDensity).toBe(DEFAULT_SETTINGS.thresholds.minLinkDensity);
		});

		it('preserves a valid maxOrphanLinks number', () => {
			expect(parse({ ai: {}, diagnostics: {}, thresholds: { maxOrphanLinks: 10 } }).thresholds.maxOrphanLinks).toBe(10);
		});

		it('falls back to default for non-number maxOrphanLinks', () => {
			expect(parse({ ai: {}, diagnostics: {}, thresholds: { maxOrphanLinks: 'many' } }).thresholds.maxOrphanLinks).toBe(DEFAULT_SETTINGS.thresholds.maxOrphanLinks);
		});
	});

	describe('adaptive threshold validation (INF-11)', () => {
		it('defaults the worker threshold, batch size and persistence leaves', () => {
			const thresholds = parse({ ai: {}, diagnostics: {} }).thresholds;
			expect(thresholds.workerThreshold).toBe(2000);
			expect(thresholds.maxBatchSize).toBe(500);
			expect(thresholds.persistIndex).toBe(true);
		});

		it('locks the full thresholds default shape', () => {
			expect(DEFAULT_SETTINGS.thresholds).toEqual({
				minLinkDensity: 0.1,
				maxOrphanLinks: 5,
				workerThreshold: 2000,
				maxBatchSize: 500,
				persistIndex: true,
			});
		});

		it('keeps the thresholds defaults in agreement with the routing constants', () => {
			expect(DEFAULT_SETTINGS.thresholds.workerThreshold).toBe(SMALL_VAULT_CUTOFF);
			expect(DEFAULT_SETTINGS.thresholds.maxBatchSize).toBe(MAX_BATCH_SIZE);
		});

		it('falls back per leaf for malformed adaptive thresholds while valid siblings survive', () => {
			const thresholds = parse({
				ai: {},
				diagnostics: {},
				thresholds: { workerThreshold: 'big', maxBatchSize: 300, persistIndex: 'yes' },
			}).thresholds;
			expect(thresholds.workerThreshold).toBe(2000);
			expect(thresholds.maxBatchSize).toBe(300);
			expect(thresholds.persistIndex).toBe(true);
		});

		it('falls back per leaf for NaN thresholds and a non-boolean persist value', () => {
			const thresholds = parse({
				ai: {},
				diagnostics: {},
				thresholds: { workerThreshold: NaN, maxBatchSize: NaN, persistIndex: 1 },
			}).thresholds;
			expect(thresholds.workerThreshold).toBe(2000);
			expect(thresholds.maxBatchSize).toBe(500);
			expect(thresholds.persistIndex).toBe(true);
		});
	});

	describe('unknown keys (future-version fields)', () => {
		it('strips a future field instead of rejecting the object', () => {
			const result = parse({ ai: {}, diagnostics: {}, thresholds: {}, futureField: 1 });
			expect(result).not.toHaveProperty('futureField');
		});
	});

	describe('D-09 secret shape', () => {
		it('does not carry a plaintext apiKey field', () => {
			expect(DEFAULT_SETTINGS.ai).not.toHaveProperty('apiKey');
			expect(parse({ ai: { apiKey: 'sk-test-123' }, diagnostics: {}, thresholds: {} }).ai).not.toHaveProperty('apiKey');
		});
	});
});

/** The real `Plugin` constructor is protected in the public typings; a subclass exposes it. */
class TestPlugin extends Plugin {}

afterEach(() => vi.restoreAllMocks());

const definitions = () => makeTab({ ai: {}, diagnostics: {}, thresholds: {} }).tab.getSettingDefinitions();

/** Sub-paged definitions nest rows under pages: flatten depth-first so lookups find rows at any depth. */
const flattenDefinitions = (items: SettingDefinitionItem[]): SettingDefinitionItem[] =>
	items.flatMap((item) => [
		item,
		...flattenDefinitions((item as { items?: SettingDefinitionItem[] }).items ?? []),
	]);

const findDefinition = (tab: SemanticGraphHealerSettingTab, name: string) =>
	flattenDefinitions(tab.getSettingDefinitions()).find((item) => 'name' in item && item.name === name);

const collectControls = (items: SettingDefinitionItem[]) =>
	flattenDefinitions(items).flatMap((item) =>
		'control' in item && item.control ? [{ key: item.control.key, type: item.control.type }] : [],
	);

/** `data__` is mock-only, so it is absent from the real `obsidian` Plugin typings. */
type DataPlugin = Plugin & { data__: unknown };

/**
 * Builds the settings tab over an in-memory `data.json` stand-in, mirroring `main.ts` wiring:
 * the plugin settings are the PARSED form of the same raw data the tab persists back into.
 */
const makeTab = (data: unknown, onIgnoreListChanged?: () => void) => {
	const app = createConfiguredApp();
	const plugin = new TestPlugin(app, createManifest()) as DataPlugin;
	plugin.data__ = data;
	plugin.settings = parseJsonSafe(data, settingsSchema, DEFAULT_SETTINGS);
	const keychain = new KeychainService(app, {
		// Same wiring as main.ts: the accessor reads the live parsed settings and writes both
		// the settings object and data.json.
		read: () => plugin.settings as PluginSettings,
		write: (next) => {
			plugin.settings = next;
			return plugin.saveData(next);
		},
	});
	const tab = new SemanticGraphHealerSettingTab(
		app,
		plugin,
		keychain,
		() => 42,
		null,
		onIgnoreListChanged,
	);
	// The mock PluginSettingTab does not populate `plugin`; assign the stand-in explicitly.
	tab.plugin = plugin;
	return { app, plugin, tab, keychain };
};

describe('control persistence (WR-06, WR-07)', () => {
	it('displays and persists the ai endpoint and model controls', async () => {
		const { plugin, tab } = makeTab({ ai: { endpoint: 'http://a:1', model: 'm1' }, diagnostics: {}, thresholds: {} });
		expect(tab.getControlValue('ai-endpoint')).toBe('http://a:1');
		expect(tab.getControlValue('ai-model')).toBe('m1');

		await tab.setControlValue('ai-endpoint', 'http://b:2');
		await tab.setControlValue('ai-model', 'm2');

		const settings = plugin.settings as PluginSettings;
		expect(settings.ai.endpoint).toBe('http://b:2');
		expect(settings.ai.model).toBe('m2');
		const persisted = plugin.data__ as { ai: { endpoint: string; model: string } };
		expect(persisted.ai.endpoint).toBe('http://b:2');
		expect(persisted.ai.model).toBe('m2');
	});

	it('rebuilds the AI composition after an AI control save, and only then', async () => {
		const { plugin, tab } = makeTab({ ai: { enabled: true }, diagnostics: {}, thresholds: {} });
		const rebuild = vi.fn();
		(plugin as unknown as { rebuildAiComposition?: () => void }).rebuildAiComposition = rebuild;
		await tab.setControlValue('ai-enabled', false);
		expect(rebuild).toHaveBeenCalledTimes(1);
		await tab.setControlValue('worker-threshold', 3000);
		expect(rebuild).toHaveBeenCalledTimes(1);
	});

	it('bounds persisted AI timeout leaves into the pinned budget range at parse', () => {
		const parsed = parseJsonSafe(
			{ ai: { primaryTimeoutMs: 1_000_000_000, validatorTimeoutMs: 1_000_000_000, system1TimeoutMs: -5 } },
			settingsSchema,
			DEFAULT_SETTINGS,
		);
		expect(parsed.ai.primaryTimeoutMs).toBe(60000);
		expect(parsed.ai.validatorTimeoutMs).toBe(60000);
		expect(parsed.ai.system1TimeoutMs).toBe(3000);
	});

	it('does not rewrite data.json for an unhandled control key', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const save = vi.spyOn(plugin, 'saveData');
		await tab.setControlValue('future-control', 1);
		expect(save).not.toHaveBeenCalled();
	});

	it('preserves unknown top-level keys across a control change', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {}, futureField: 1 });
		await tab.setControlValue('ai-enabled', true);
		expect((plugin.data__ as Record<string, unknown>).futureField).toBe(1);
	});

	it('keeps the other sections when a corrupt section is toggled', async () => {
		const { plugin, tab } = makeTab({ ai: null, diagnostics: { autoRunOnOpen: false }, thresholds: { maxOrphanLinks: 9 } });
		await tab.setControlValue('ai-enabled', true);
		const persisted = plugin.data__ as { thresholds: { maxOrphanLinks: number } };
		expect(persisted.thresholds.maxOrphanLinks).toBe(9);
	});

	it('never mutates DEFAULT_SETTINGS', async () => {
		const snapshot = structuredClone(DEFAULT_SETTINGS);
		const { tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		await tab.setControlValue('ai-enabled', true);
		await tab.setControlValue('ai-endpoint', 'http://x:1');
		expect(DEFAULT_SETTINGS).toEqual(snapshot);
	});

	it('displays and persists the adaptive threshold controls', async () => {
		const { plugin, tab } = makeTab({
			ai: {},
			diagnostics: {},
			thresholds: { workerThreshold: 3000, maxBatchSize: 250, persistIndex: false },
			futureField: 1,
		});
		expect(tab.getControlValue('worker-threshold')).toBe(3000);
		expect(tab.getControlValue('max-batch-size')).toBe(250);
		expect(tab.getControlValue('persist-index')).toBe(false);

		await tab.setControlValue('worker-threshold', 2500.4);
		await tab.setControlValue('max-batch-size', 5000);
		await tab.setControlValue('persist-index', true);

		const settings = plugin.settings as PluginSettings;
		expect(settings.thresholds.workerThreshold).toBe(2500);
		expect(settings.thresholds.maxBatchSize).toBe(2000);
		expect(settings.thresholds.persistIndex).toBe(true);
		const persisted = plugin.data__ as { thresholds: PluginSettings['thresholds']; futureField: number };
		expect(persisted.thresholds.workerThreshold).toBe(2500);
		expect(persisted.thresholds.maxBatchSize).toBe(2000);
		expect(persisted.thresholds.persistIndex).toBe(true);
		expect(persisted.futureField).toBe(1);
	});

	it('rejects malformed adaptive threshold control values without writing', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const save = vi.spyOn(plugin, 'saveData');
		await tab.setControlValue('worker-threshold', -1);
		await tab.setControlValue('worker-threshold', 'big');
		await tab.setControlValue('worker-threshold', NaN);
		await tab.setControlValue('max-batch-size', Infinity);
		await tab.setControlValue('max-batch-size', '500');
		await tab.setControlValue('persist-index', 'yes');
		expect(save).not.toHaveBeenCalled();
	});
});

describe('repair ignore-list persistence (REP-07)', () => {
	it('stamps addedAt from the injected clock and writes a canonical sorted deduped list', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		await tab.setControlValue('repair-ignored-pairs', ['b.md|a.md', 'b.md|a.md']);
		expect((plugin.settings as PluginSettings).repair).toEqual({
			ignoredPairs: [{ pair: 'a.md|b.md', addedAt: 42 }],
			learnedWeights: {},
		});
		expect((plugin.data__ as { repair?: unknown }).repair).toEqual({
			ignoredPairs: [{ pair: 'a.md|b.md', addedAt: 42 }],
		});
	});

	it('preserves an unknown top-level key already present in the raw data.json', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {}, futureField: 1 });
		await tab.setControlValue('repair-ignored-pairs', ['a.md|b.md']);
		expect((plugin.data__ as Record<string, unknown>).futureField).toBe(1);
	});

	it('preserves an external data.json change made after the plugin loaded', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		(plugin.data__ as Record<string, unknown>).externalKey = 'from-sync';
		await tab.setControlValue('repair-ignored-pairs', ['a.md|b.md']);
		expect((plugin.data__ as Record<string, unknown>).externalKey).toBe('from-sync');
	});

	it('leaves the repair section untouched when an unrelated control changes', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		(plugin.data__ as { repair?: unknown }).repair = {
			ignoredPairs: [{ pair: 'x.md|y.md', addedAt: 5 }],
			futureRepairKey: 1,
		};

		await tab.setControlValue('ai-provider', 'openai');

		expect((plugin.data__ as { repair?: unknown }).repair).toEqual({
			ignoredPairs: [{ pair: 'x.md|y.md', addedAt: 5 }],
			futureRepairKey: 1,
		});
		// The in-memory copy carries the external repair change instead of the stale one.
		expect((plugin.settings as PluginSettings).repair.ignoredPairs).toEqual([
			{ pair: 'x.md|y.md', addedAt: 5 },
		]);
	});

	it('keeps an externally added ai field when the ignore list is written', async () => {
		const { plugin, tab } = makeTab({ ai: { endpoint: 'http://a:1' }, diagnostics: {}, thresholds: {} });
		(plugin.data__ as { ai: Record<string, unknown> }).ai.externalField = 'kept';

		await tab.setControlValue('repair-ignored-pairs', ['a.md|b.md']);

		expect((plugin.data__ as { ai: Record<string, unknown> }).ai.externalField).toBe('kept');
	});

	it('reports the entries the cap dropped instead of discarding them silently', async () => {
		const { tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const notice = vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');
		const over = Array.from({ length: IGNORE_MAX_PAIRS + 2 }, (_, index) => ({
			pair: `note-${String(index).padStart(4, '0')}.md|x.md`,
			addedAt: index + 1,
		}));

		await tab.setControlValue('repair-ignored-pairs', over);

		const messages = notice.mock.calls.map(([message]) =>
			typeof message === 'string' ? message : (message.textContent ?? ''),
		);
		expect(messages.some((message) => message.includes('dropped 2'))).toBe(true);
	});

	it('reads the list back and clears it', async () => {
		const { plugin, tab } = makeTab({
			ai: {},
			diagnostics: {},
			thresholds: {},
			repair: { ignoredPairs: [{ pair: 'a.md|b.md', addedAt: 7 }] },
		});
		expect(tab.getControlValue('repair-ignored-pairs')).toEqual([{ pair: 'a.md|b.md', addedAt: 7 }]);
		await tab.setControlValue('repair-ignored-pairs', []);
		expect((plugin.settings as PluginSettings).repair).toEqual({ ignoredPairs: [], learnedWeights: {} });
		expect((plugin.data__ as { repair?: unknown }).repair).toEqual({ ignoredPairs: [] });
	});

	it('ignores a malformed control value without writing', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const save = vi.spyOn(plugin, 'saveData');
		await tab.setControlValue('repair-ignored-pairs', 'bogus');
		await tab.setControlValue('repair-ignored-pairs', null);
		await tab.setControlValue('repair-ignored-pairs', 42);
		await tab.setControlValue('repair-ignored-pairs', { pair: 'a.md|b.md' });
		expect(save).not.toHaveBeenCalled();
	});

	it('round-trips persisted entries through settingsSchema', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		await tab.setControlValue('repair-ignored-pairs', ['b.md|a.md', { pair: 'c.md|d.md', addedAt: 9 }]);
		const reparsed = settingsSchema.parse(plugin.data__);
		expect(reparsed.repair).toEqual({
			ignoredPairs: [
				{ pair: 'a.md|b.md', addedAt: 42 },
				{ pair: 'c.md|d.md', addedAt: 9 },
			],
			learnedWeights: {},
		});
	});

	it('renders the ignore row with the current count and a clear action', () => {
		const { tab } = makeTab({
			ai: {},
			diagnostics: {},
			thresholds: {},
			repair: { ignoredPairs: [{ pair: 'a.md|b.md', addedAt: 1 }] },
		});
		const row = findDefinition(tab, 'Ignored note pairs');
		expect(row).toBeDefined();
		const render = row && 'render' in row ? row.render : undefined;
		expect(render).toBeTypeOf('function');
		if (!render) return;
		const setDesc = vi.spyOn(Setting.prototype, 'setDesc');
		const setControlValue = vi.spyOn(tab, 'setControlValue').mockResolvedValue(undefined);
		const setting = new Setting(document.body.createDiv());
		render(setting, {} as SettingGroup);
		expect(setDesc).toHaveBeenCalledWith(expect.stringContaining('1 of 2000'));
		setting.controlEl.querySelector('button')?.click();
		expect(setControlValue).toHaveBeenCalledWith('repair-ignored-pairs', []);
	});
});

describe('ignore-list invalidation from the settings tab (REP-07)', () => {
	it('dispatches the ignore-list-changed event so an open dashboard stops hiding a cleared pair', async () => {
		// The production chain: the tab's clear persists through the merge-on-write
		// tail, then notifies, and the dashboard store listening on the repair bus
		// drops its memo and re-reads the matcher - no new detection report.
		const bus = new EventTarget();
		const ignoredPair = { pair: 'notes/A.md|notes/B.md', addedAt: 1 };
		const { plugin, tab } = makeTab(
			{ ai: {}, diagnostics: {}, thresholds: {}, repair: { ignoredPairs: [ignoredPair] } },
			() => bus.dispatchEvent(new CustomEvent(IGNORE_LIST_CHANGED_EVENT)),
		);
		const finding = makeFinding({ notes: ['notes/A.md', 'notes/B.md'] });
		const store = new DashboardStore({
			reports: bus,
			repairReports: bus,
			getLastReport: () => makeDetectionReport({ findings: [finding] }),
			isIgnored: (a, b) =>
				isIgnored((plugin.settings as PluginSettings).repair.ignoredPairs, a, b),
		});
		try {
			expect(store.filteredFindings).toHaveLength(0);

			await tab.setControlValue('repair-ignored-pairs', []);

			expect(store.filteredFindings).toHaveLength(1);
		} finally {
			store.dispose();
		}
	});

	it('does not dispatch for an unrelated control change', async () => {
		const notify = vi.fn();
		const { tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} }, notify);

		await tab.setControlValue('ai-enabled', false);

		expect(notify).not.toHaveBeenCalled();
	});
});

describe('repair learned-weights persistence (REP-12)', () => {
	it('canonicalizes on write: sparse, clamped, per-entry tolerant, and reads back', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		await tab.setControlValue('repair-learned-weights', {
			'add-reciprocal': 1.1,
			'create-moc': 1,
			'break-cycle': Number.NaN,
			'split-moc': 5,
			'choose-branch': 'high',
			'not-a-kind': 1.5,
		});
		const weights = { 'add-reciprocal': 1.1, 'split-moc': 2 };
		expect(tab.getControlValue('repair-learned-weights')).toEqual(weights);
		expect((plugin.settings as PluginSettings).repair.learnedWeights).toEqual(weights);
		expect((plugin.data__ as { repair?: { learnedWeights?: unknown } }).repair?.learnedWeights).toEqual(weights);
		const reparsed = settingsSchema.parse(plugin.data__);
		expect(reparsed.repair.learnedWeights).toEqual(weights);
	});

	it('survives a hostile concurrent edit to the ai section byte-for-byte (P8-8 pin)', async () => {
		const { plugin, tab } = makeTab({
			ai: { endpoint: 'http://a:1', model: 'm1' },
			diagnostics: {},
			thresholds: {},
			repair: { ignoredPairs: [{ pair: 'x.md|y.md', addedAt: 5 }], futureRepairKey: 1 },
		});
		// A sync write from another device lands after this plugin loaded its settings.
		const data = plugin.data__ as { ai: Record<string, unknown>; repair: Record<string, unknown> };
		data.ai.endpoint = 'http://sync:9';
		data.ai.externalField = 'kept';
		data.repair.futureRepairKey = 2;

		await tab.setControlValue('repair-learned-weights', { 'add-reciprocal': 1.1 });

		const persisted = plugin.data__ as {
			ai: Record<string, unknown>;
			repair: Record<string, unknown>;
		};
		expect(persisted.ai).toEqual({ endpoint: 'http://sync:9', model: 'm1', externalField: 'kept' });
		expect(persisted.repair.futureRepairKey).toBe(2);
		expect(persisted.repair.ignoredPairs).toEqual([{ pair: 'x.md|y.md', addedAt: 5 }]);
		expect(persisted.repair.learnedWeights).toEqual({ 'add-reciprocal': 1.1 });
		// In-memory followed the persisted merge, hostile edit included.
		expect((plugin.settings as PluginSettings).ai.endpoint).toBe('http://sync:9');
		expect((plugin.settings as PluginSettings).repair.ignoredPairs).toEqual([
			{ pair: 'x.md|y.md', addedAt: 5 },
		]);
	});

	it('preserves learned weights when the ignore list is written', async () => {
		const { plugin, tab } = makeTab({
			ai: {},
			diagnostics: {},
			thresholds: {},
			repair: { learnedWeights: { 'add-reciprocal': 1.1 } },
		});
		await tab.setControlValue('repair-ignored-pairs', ['a.md|b.md']);
		expect((plugin.settings as PluginSettings).repair).toEqual({
			ignoredPairs: [{ pair: 'a.md|b.md', addedAt: 42 }],
			learnedWeights: { 'add-reciprocal': 1.1 },
		});
		expect(
			(plugin.data__ as { repair?: { learnedWeights?: unknown } }).repair?.learnedWeights,
		).toEqual({ 'add-reciprocal': 1.1 });
	});

	it('ignores a malformed control value without writing', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const save = vi.spyOn(plugin, 'saveData');
		await tab.setControlValue('repair-learned-weights', 'bogus');
		await tab.setControlValue('repair-learned-weights', null);
		await tab.setControlValue('repair-learned-weights', 42);
		await tab.setControlValue('repair-learned-weights', [1.1]);
		await tab.setControlValue('repair-learned-weights', undefined);
		expect(save).not.toHaveBeenCalled();
	});

	it('renders the learned-weights row with the current count and a reset action', () => {
		const { tab } = makeTab({
			ai: {},
			diagnostics: {},
			thresholds: {},
			repair: { learnedWeights: { 'add-reciprocal': 1.1, 'create-moc': 0.9 } },
		});
		const row = findDefinition(tab, 'Learned suggestion weights');
		expect(row).toBeDefined();
		const render = row && 'render' in row ? row.render : undefined;
		expect(render).toBeTypeOf('function');
		if (!render) return;
		const setDesc = vi.spyOn(Setting.prototype, 'setDesc');
		const setting = new Setting(document.body.createDiv());
		render(setting, {} as SettingGroup);
		expect(setDesc).toHaveBeenCalledWith(expect.stringContaining('2 learned'));
		const button = setting.controlEl.querySelector('button');
		expect(button?.disabled).toBe(false);
	});

	it('disables reset when no weights are learned', () => {
		const { tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const row = findDefinition(tab, 'Learned suggestion weights');
		const render = row && 'render' in row ? row.render : undefined;
		expect(render).toBeTypeOf('function');
		if (!render) return;
		const setting = new Setting(document.body.createDiv());
		render(setting, {} as SettingGroup);
		expect(setting.controlEl.querySelector('button')?.disabled).toBe(true);
	});

	it('reset clears the record in one merge-on-write and records the reset exactly once (W-03-1)', async () => {
		const { plugin, tab } = makeTab({
			ai: {},
			diagnostics: {},
			thresholds: {},
			repair: {
				ignoredPairs: [{ pair: 'x.md|y.md', addedAt: 5 }],
				learnedWeights: { 'add-reciprocal': 1.1 },
			},
		});
		const noteLearningReset = vi.fn((_at: number) => undefined);
		(plugin as unknown as { repairService?: unknown }).repairService = { noteLearningReset };
		const row = findDefinition(tab, 'Learned suggestion weights');
		const render = row && 'render' in row ? row.render : undefined;
		expect(render).toBeTypeOf('function');
		if (!render) return;
		const setting = new Setting(document.body.createDiv());
		render(setting, {} as SettingGroup);

		setting.controlEl.querySelector('button')?.click();

		await vi.waitFor(() => expect(noteLearningReset).toHaveBeenCalledTimes(1));
		expect(noteLearningReset).toHaveBeenCalledWith(42);
		expect((plugin.settings as PluginSettings).repair.learnedWeights).toEqual({});
		expect((plugin.settings as PluginSettings).repair.ignoredPairs).toEqual([
			{ pair: 'x.md|y.md', addedAt: 5 },
		]);
		expect((plugin.data__ as { repair?: { learnedWeights?: unknown } }).repair?.learnedWeights).toEqual({});
	});

	it('reset still clears the record before the repair pipeline exists (optional-chain window)', async () => {
		const { plugin, tab } = makeTab({
			ai: {},
			diagnostics: {},
			thresholds: {},
			repair: { learnedWeights: { 'add-reciprocal': 1.1 } },
		});
		// The real plugin class declares the field (present, undefined until the
		// pipeline is built); the mock throws on undeclared access, so declare it.
		(plugin as unknown as { repairService?: unknown }).repairService = undefined;
		const row = findDefinition(tab, 'Learned suggestion weights');
		const render = row && 'render' in row ? row.render : undefined;
		expect(render).toBeTypeOf('function');
		if (!render) return;
		const setting = new Setting(document.body.createDiv());
		render(setting, {} as SettingGroup);

		setting.controlEl.querySelector('button')?.click();

		await vi.waitFor(() =>
			expect((plugin.settings as PluginSettings).repair.learnedWeights).toEqual({}),
		);
	});
});

describe('declarative settings disclosure', () => {
	it('declares the AI provider key row as a render row, not a secret control', () => {
		const rows = flattenDefinitions(definitions());
		const secret = rows.find((row) => 'name' in row && row.name === 'AI provider key');
		expect(secret).toBeDefined();
		expect(secret && 'control' in secret).toBe(false);
		expect(secret && 'render' in secret && typeof secret.render).toBe('function');
	});

	it('keeps the Optional dependencies row text-only so no key can be stripped on load', () => {
		const row = flattenDefinitions(definitions()).find(
			(item) => 'name' in item && item.name === 'Optional dependencies',
		);
		expect(row).toBeDefined();
		expect(row && 'control' in row).toBe(false);
	});

	it('pins the manifest floor to 1.13.2, the declarative-settings floor, with no secret control declared', () => {
		const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'manifest.json'), 'utf8')) as {
			minAppVersion: string;
			isDesktopOnly: boolean;
		};
		expect(manifest.minAppVersion).toBe('1.13.2');
		expect(manifest.isDesktopOnly).toBe(true);
	});
});

describe('AI provider key control (G-01)', () => {
	it('persists the selected secret name as the reference and reads it back', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		await tab.setControlValue('ai-secret', 'openai-key');
		expect((plugin.settings as PluginSettings).ai.apiKeySecretId).toBe('openai-key');
		expect(tab.getControlValue('ai-secret')).toBe('openai-key');
		expect((plugin.data__ as { ai: { apiKeySecretId: string } }).ai.apiKeySecretId).toBe('openai-key');
	});

	it('never writes the selected name into the credential store', async () => {
		const { app, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const setSecret = vi.spyOn(app.secretStorage, 'setSecret');
		await tab.setControlValue('ai-secret', 'openai-key');
		expect(setSecret).not.toHaveBeenCalled();
	});

	it('persists a whitespace-padded reference trimmed', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		await tab.setControlValue('ai-secret', '  openai-key  ');
		expect((plugin.settings as PluginSettings).ai.apiKeySecretId).toBe('openai-key');
	});

	it('returns the reference, never the stored secret value', async () => {
		const { app, plugin, tab } = makeTab({ ai: { apiKeySecretId: 'openai-key' }, diagnostics: {}, thresholds: {} });
		app.secretStorage.setSecret('openai-key', 'sk-real-value');
		expect(tab.getControlValue('ai-secret')).toBe('openai-key');
		expect(JSON.stringify(plugin.data__)).not.toContain('sk-real-value');
	});

	it('clears the reference without touching the shared SecretStorage entry', async () => {
		const { app, plugin, tab } = makeTab({ ai: { apiKeySecretId: 'openai-key' }, diagnostics: {}, thresholds: {} });
		app.secretStorage.setSecret('openai-key', 'shared-value');
		await tab.setControlValue('ai-secret', '');
		expect((plugin.settings as PluginSettings).ai.apiKeySecretId).toBe('');
		expect(app.secretStorage.getSecret('openai-key')).toBe('shared-value');
	});

	it('clearing through the tab drops the fallback record and leaves the shared entry', async () => {
		const { app, plugin, tab, keychain } = makeTab({ ai: { apiKeySecretId: 'openai-key' }, diagnostics: {}, thresholds: {} });
		// Force the fallback path for the seed, then restore the primary store.
		const unavailable = vi.spyOn(app.secretStorage, 'setSecret').mockImplementation(() => {
			throw new Error('Secure storage is not available.');
		});
		await keychain.set('openai-key', 'fb-value');
		unavailable.mockRestore();
		app.secretStorage.setSecret('openai-key', 'shared-value');
		await tab.setControlValue('ai-secret', '');
		expect((plugin.settings as PluginSettings).ai.apiKeySecretId).toBe('');
		expect((plugin.settings as PluginSettings).ai.fallbackKeys['openai-key']).toBeUndefined();
		expect(app.secretStorage.getSecret('openai-key')).toBe('shared-value');
	});

	it('clearing an already-empty reference is a no-op', async () => {
		const { app, plugin, tab, keychain } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		app.secretStorage.setSecret(AI_PROVIDER_KEY_ID, 'stored');
		const save = vi.spyOn(plugin, 'saveData');
		await tab.setControlValue('ai-secret', '');
		expect(await keychain.get(AI_PROVIDER_KEY_ID)).toBe('stored');
		expect(save).not.toHaveBeenCalled();
	});

	it('mounts a masked SecretComponent that displays the reference and forwards the selected name', () => {
		const { tab } = makeTab({ ai: { apiKeySecretId: 'stored-key' }, diagnostics: {}, thresholds: {} });
		const row = findDefinition(tab, 'AI provider key');
		const render = row && 'render' in row ? row.render : undefined;
		expect(render).toBeTypeOf('function');
		if (!render) return;
		const setValue = vi.spyOn(SecretComponent.prototype, 'setValue');
		const onChange = vi.spyOn(SecretComponent.prototype, 'onChange');
		const setControlValue = vi.spyOn(tab, 'setControlValue');
		const setting = new Setting(document.body.createDiv());
		render(setting, {} as SettingGroup);
		expect(setValue).toHaveBeenCalledWith('stored-key');
		const callback = onChange.mock.calls[0]?.[0];
		expect(callback).toBeTypeOf('function');
		callback?.('openai-key');
		expect(setControlValue).toHaveBeenCalledWith('ai-secret', 'openai-key');
		callback?.(null);
		expect(setControlValue).toHaveBeenCalledWith('ai-secret', '');
	});
});

describe('declared control surface', () => {
	it('drives every declared control key and uses only supported control types', async () => {
		const { tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const controls = collectControls(tab.getSettingDefinitions());
		// A sample per declared control: a newly added control fails until one is added here.
		const samples: Record<string, { input: unknown; expected: unknown }> = {
			'ai-enabled': { input: true, expected: true },
			'ai-provider': { input: 'openai', expected: 'openai' },
			'ai-endpoint': { input: 'http://x:1', expected: 'http://x:1' },
			'ai-model': { input: 'm1', expected: 'm1' },
			'worker-threshold': { input: 3000, expected: 3000 },
			'max-batch-size': { input: 250, expected: 250 },
			'persist-index': { input: false, expected: false },
			'repair-tag-threshold': { input: 0.7, expected: 0.7 },
			'repair-tag-exclusions': { input: 'moc, index', expected: 'moc, index' },
			'profile-active': { input: 'custom', expected: 'custom' },
			'export-folder': { input: 'Reports/exports', expected: 'Reports/exports' },
			'ai-secondary-endpoint': { input: 'http://s:2', expected: 'http://s:2' },
			'ai-secondary-model': { input: 'm2', expected: 'm2' },
			'ai-primary-timeout': { input: 11000, expected: 11000 },
			'ai-secondary-timeout': { input: 21000, expected: 21000 },
			'ai-validator-timeout': { input: 16000, expected: 16000 },
			'ai-embedding-route': { input: 'in-plugin-cdn', expected: 'in-plugin-cdn' },
			'ai-in-plugin-embeddings': { input: true, expected: true },
			'ai-in-plugin-path': { input: '/tmp/tjs', expected: '/tmp/tjs' },
			'ai-strict-output-filter': { input: false, expected: false },
			'ai-system1-enabled': { input: true, expected: true },
			'ai-system1-endpoint': { input: 'http://s1:8017', expected: 'http://s1:8017' },
			'ai-system1-timeout': { input: 12000, expected: 12000 },
		};
		expect(controls.map((control) => control.key).filter((key) => !(key in samples))).toEqual([]);
		const supported = new Set(['toggle', 'dropdown', 'text', 'textarea', 'number', 'file', 'folder', 'slider', 'color']);
		expect(controls.filter((control) => !supported.has(control.type)).map((control) => `${control.key}:${control.type}`)).toEqual([]);
		for (const { key } of controls) {
			const sample = samples[key];
			if (!sample) continue;
			await tab.setControlValue(key, sample.input);
			expect(tab.getControlValue(key)).toEqual(sample.expected);
		}
	});
});

describe('repair tag propagation settings (REP-09)', () => {
	 it('reads a persisted threshold and exclusions back through the schema', () => {
		const result = parse({ repair: { tagPropagation: { threshold: 0.6, exclusions: ['draft'] } } });
		 expect(result.repair.tagPropagation).toEqual({ threshold: 0.6, exclusions: ['draft'] });
	});

	 it('reads the persisted leaf through the planner-supplier shape exactly', () => {
		const result = parse({ repair: { tagPropagation: { threshold: 0.6, exclusions: ['draft'] } } });
		// The shape the repair pipeline's tagSettings supplier hands the planner.
		const supplierShape: { threshold: number; exclusions: readonly string[] } =
			result.repair.tagPropagation ?? { threshold: 0.8, exclusions: [] };
		 expect(supplierShape).toEqual({ threshold: 0.6, exclusions: ['draft'] });
	});

	 it('sanitizes malformed leaves per leaf while valid siblings survive', () => {
		const clamped = parse({ repair: { tagPropagation: { threshold: 2, exclusions: [' Draft ', 42, 'draft', ''] } } });
		 expect(clamped.repair.tagPropagation).toEqual({ threshold: 1, exclusions: ['draft'] });
		const fallback = parse({ repair: { tagPropagation: { threshold: 'high', exclusions: 'draft' } } });
		 expect(fallback.repair.tagPropagation).toEqual({ threshold: 0.8, exclusions: ['moc', 'index', 'dashboard'] });
	});

	 it('pins schema, settings-control and planner tag defaults together', () => {
		const { tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {}, repair: { ignoredPairs: [] } });
		expect(tab.getControlValue('repair-tag-threshold')).toBe(DEFAULT_TAG_PROPAGATION.threshold);
		expect(tab.getControlValue('repair-tag-exclusions')).toBe(
			DEFAULT_TAG_PROPAGATION.exclusions.join(', '),
		);
		const schemaDefaults = parse({
			repair: { tagPropagation: { threshold: 'high', exclusions: 'draft' } },
		}).repair.tagPropagation;
		expect(schemaDefaults).toEqual({
			threshold: DEFAULT_TAG_PROPAGATION.threshold,
			exclusions: [...DEFAULT_TAG_PROPAGATION.exclusions],
		});
	});

	 it('persists threshold and exclusions through the merge-on-write patch path only', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {}, repair: { ignoredPairs: [{ pair: 'a.md|b.md', addedAt: 3 }] }, futureField: 1 });
		 expect(tab.getControlValue('repair-tag-threshold')).toBe(0.8);
		 expect(tab.getControlValue('repair-tag-exclusions')).toBe('moc, index, dashboard');
		await tab.setControlValue('repair-tag-threshold', 0.6);
		await tab.setControlValue('repair-tag-exclusions', 'Draft, moc');
		const settings = plugin.settings as PluginSettings;
		 expect(settings.repair.tagPropagation).toEqual({ threshold: 0.6, exclusions: ['draft', 'moc'] });
		 expect(settings.repair.ignoredPairs).toEqual([{ pair: 'a.md|b.md', addedAt: 3 }]);
		const persisted = plugin.data__ as { repair?: { tagPropagation?: unknown; ignoredPairs?: unknown }; futureField?: number };
		 expect(persisted.repair?.tagPropagation).toEqual({ threshold: 0.6, exclusions: ['draft', 'moc'] });
		 expect(persisted.futureField).toBe(1);
		 expect(parse(plugin.data__).repair.tagPropagation).toEqual({ threshold: 0.6, exclusions: ['draft', 'moc'] });
	});

	 it('ignores malformed tag control values without writing', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const save = vi.spyOn(plugin, 'saveData');
		await tab.setControlValue('repair-tag-threshold', 'high');
		await tab.setControlValue('repair-tag-threshold', Number.NaN);
		await tab.setControlValue('repair-tag-exclusions', 42);
		await tab.setControlValue('repair-tag-exclusions', ['draft']);
		 expect(save).not.toHaveBeenCalled();
	});
});

describe('declarative settings sub-pages', () => {
	const pagesOf = (tab: SemanticGraphHealerSettingTab) =>
		tab.getSettingDefinitions().filter((item) => 'type' in item && item.type === 'page');
	const pageItems = (tab: SemanticGraphHealerSettingTab, pageName: string) => {
		const page = pagesOf(tab).find((item) => 'name' in item && item.name === pageName);
		return (page as { items?: SettingDefinitionItem[] } | undefined)?.items ?? [];
	};
	const namesOf = (items: SettingDefinitionItem[]) =>
		items.map((item) => ('name' in item ? item.name : undefined));

	it('groups every control under the named sub-pages with render rows inside their pages', () => {
		const { tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const pages = pagesOf(tab);
		expect(pages).toHaveLength(6);
		expect(pages.map((page) => ('name' in page ? page.name : undefined))).toEqual([
			'Profile',
			'Analysis',
			'Repair',
			'AI & privacy',
			'Performance',
			'Data & export',
		]);
		const aiPage = pageItems(tab, 'AI & privacy');
		const secret = aiPage.find((item) => 'name' in item && item.name === 'AI provider key');
		expect(secret && 'render' in secret && typeof secret.render).toBe('function');
		expect(namesOf(aiPage)).toContain('Optional dependencies');
		const repairPage = pageItems(tab, 'Repair');
		expect(namesOf(repairPage)).toContain('Ignored note pairs');
		expect(namesOf(repairPage)).toContain('Learned suggestion weights');
		// No control lives at the top level any more: pages carry everything.
		expect(collectControls(tab.getSettingDefinitions()).length).toBeGreaterThan(0);
		expect(pages.some((page) => 'control' in page && Boolean(page.control))).toBe(false);
	});

	it('offers the active profile dropdown on the Profile page', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const profilePage = pageItems(tab, 'Profile');
		const dropdown = profilePage.find(
			(item) => 'control' in item && item.control?.key === 'profile-active',
		);
		expect(dropdown && 'control' in dropdown && dropdown.control?.type).toBe('dropdown');
		await tab.setControlValue('profile-active', 'custom');
		expect(tab.getControlValue('profile-active')).toBe('custom');
		expect((plugin.data__ as { profile?: { active?: string } }).profile?.active).toBe('custom');
	});

	it('round-trips every pre-existing control key from its pre-re-scope stored location', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		await tab.setControlValue('ai-enabled', true);
		await tab.setControlValue('ai-provider', 'openai');
		await tab.setControlValue('ai-endpoint', 'http://b:2');
		await tab.setControlValue('ai-model', 'm2');
		await tab.setControlValue('ai-secret', 'openai-key');
		await tab.setControlValue('worker-threshold', 2500);
		await tab.setControlValue('max-batch-size', 750);
		await tab.setControlValue('persist-index', false);
		await tab.setControlValue('repair-tag-threshold', 0.6);
		await tab.setControlValue('repair-tag-exclusions', 'Draft, moc');
		const persisted = plugin.data__ as PluginSettings & {
			repair: PluginSettings['repair'] & { tagPropagation?: { threshold: number; exclusions: string[] } };
		};
		expect(persisted.ai.enabled).toBe(true);
		expect(persisted.ai.provider).toBe('openai');
		expect(persisted.ai.endpoint).toBe('http://b:2');
		expect(persisted.ai.model).toBe('m2');
		expect(persisted.ai.apiKeySecretId).toBe('openai-key');
		expect(persisted.thresholds.workerThreshold).toBe(2500);
		expect(persisted.thresholds.maxBatchSize).toBe(750);
		expect(persisted.thresholds.persistIndex).toBe(false);
		expect(persisted.repair.tagPropagation).toEqual({ threshold: 0.6, exclusions: ['draft', 'moc'] });
		expect(tab.getControlValue('ai-enabled')).toBe(true);
		expect(tab.getControlValue('repair-tag-threshold')).toBe(0.6);
	});

	it('declares no diagnostics controls while schema defaults remain parseable', () => {
		const { tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const keys = collectControls(tab.getSettingDefinitions()).map((control) => control.key);
		expect(keys.filter((key) => /diagnostics|autoRun|minScore/i.test(key))).toEqual([]);
		expect(flattenDefinitions(tab.getSettingDefinitions()).some(
			(item) => 'name' in item && /auto-run|minimum score/i.test(item.name),
		)).toBe(false);
		expect(parse({ diagnostics: {} }).diagnostics).toEqual(DEFAULT_SETTINGS.diagnostics);
		expect(parse({ diagnostics: { autoRunOnOpen: false, minScoreThreshold: 0.7 } }).diagnostics).toEqual({
			autoRunOnOpen: false,
			minScoreThreshold: 0.7,
		});
	});

	it('wires the export-folder folder control under Data & export to the profile leaf', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const dataPage = pageItems(tab, 'Data & export');
		const folder = dataPage.find((item) => 'control' in item && item.control?.key === 'export-folder');
		expect(folder && 'control' in folder && folder.control?.type).toBe('folder');
		await tab.setControlValue('export-folder', 'Reports/exports');
		expect(tab.getControlValue('export-folder')).toBe('Reports/exports');
		expect((plugin.data__ as { profile?: { exportFolder?: string } }).profile?.exportFolder).toBe(
			'Reports/exports',
		);
		expect((plugin.settings as PluginSettings).profile.exportFolder).toBe('Reports/exports');
	});

	it('keeps the secret empty-string early return after the re-scope', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const save = vi.spyOn(plugin, 'saveData');
		await tab.setControlValue('ai-secret', '');
		await tab.setControlValue('ai-secret', '   ');
		expect(save).not.toHaveBeenCalled();
	});
});

describe('AI & privacy page completion (semantic layer close-out)', () => {
	const SYSTEM1_WARNING =
		'Uncalibrated decisions. Probabilities are not validated on your vault and may be wrong. Deterministic scoring remains authoritative.';
	const aiPageItems = (tab: SemanticGraphHealerSettingTab) => {
		const page = tab
			.getSettingDefinitions()
			.find((item) => 'type' in item && item.type === 'page' && 'name' in item && item.name === 'AI & privacy');
		return (page as { items?: SettingDefinitionItem[] } | undefined)?.items ?? [];
	};

	it('declares every pinned control key mapping to its declared leaf', () => {
		const { tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const controls = new Map(
			aiPageItems(tab).flatMap((item) =>
				'control' in item && item.control ? [[item.control.key, item.control.type] as const] : [],
			),
		);
		const pinned: Array<[string, string]> = [
			['ai-secondary-endpoint', 'text'],
			['ai-secondary-model', 'text'],
			['ai-primary-timeout', 'number'],
			['ai-secondary-timeout', 'number'],
			['ai-validator-timeout', 'number'],
			['ai-embedding-route', 'dropdown'],
			['ai-in-plugin-embeddings', 'toggle'],
			['ai-in-plugin-path', 'text'],
			['ai-strict-output-filter', 'toggle'],
			['ai-system1-enabled', 'toggle'],
			['ai-system1-endpoint', 'text'],
			['ai-system1-timeout', 'number'],
		];
		for (const [key, type] of pinned) expect(controls.get(key), key).toBe(type);
		const route = aiPageItems(tab).find(
			(item) => 'control' in item && item.control?.key === 'ai-embedding-route',
		);
		const routeOptions =
			route && 'control' in route
				? (route.control as { options?: Record<string, string> }).options
				: undefined;
		expect(routeOptions).toEqual({
			provider: 'Provider',
			'in-plugin-path': 'In-plugin path',
			'in-plugin-cdn': 'In-plugin CDN',
		});
	});

	it('renders the System-1 warning row with the toggle off and on, and repeats it in the toggle desc', async () => {
		const { tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const warningRow = () =>
			aiPageItems(tab).find((item) => 'name' in item && item.name === 'System-1 calibration');
		const toggleDesc = () =>
			aiPageItems(tab).find(
				(item) => 'control' in item && item.control?.key === 'ai-system1-enabled',
			);
		for (const state of [false, true]) {
			await tab.setControlValue('ai-system1-enabled', state);
			const row = warningRow();
			expect(row, `warning row with toggle ${state}`).toBeDefined();
			expect(row && 'desc' in row ? row.desc : undefined).toBe(SYSTEM1_WARNING);
			expect(row && 'control' in row).toBe(false);
			expect(row && 'render' in row).toBe(false);
			const toggle = toggleDesc();
			expect(toggle && 'desc' in toggle ? toggle.desc : undefined).toBe(SYSTEM1_WARNING);
		}
	});

	it('labels the unconsumed seams honestly (System-1 status row, detection-only Smart Connections)', () => {
		const { tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const items = aiPageItems(tab);
		const status = items.find((item) => 'name' in item && item.name === 'System-1 status');
		expect(status).toBeDefined();
		expect(status && 'control' in status).toBe(false);
		const statusDesc = status && 'desc' in status && typeof status.desc === 'string' ? status.desc : '';
		expect(statusDesc).toContain('no scoring consumer reads');
		const deps = items.find((item) => 'name' in item && item.name === 'Optional dependencies');
		const depsDesc = deps && 'desc' in deps && typeof deps.desc === 'string' ? deps.desc : '';
		expect(depsDesc).toContain('detection-only');
	});

	it('round-trips every new control through the merge cycle and re-reads identically', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		await tab.setControlValue('ai-secondary-endpoint', 'http://secondary:1234');
		await tab.setControlValue('ai-secondary-model', 'secondary-model');
		await tab.setControlValue('ai-primary-timeout', 12345);
		await tab.setControlValue('ai-secondary-timeout', 23456);
		await tab.setControlValue('ai-validator-timeout', 34567);
		await tab.setControlValue('ai-embedding-route', 'in-plugin-path');
		await tab.setControlValue('ai-in-plugin-embeddings', true);
		await tab.setControlValue('ai-in-plugin-path', '/opt/transformers');
		await tab.setControlValue('ai-strict-output-filter', false);
		await tab.setControlValue('ai-system1-enabled', true);
		await tab.setControlValue('ai-system1-endpoint', 'http://127.0.0.1:9999');
		await tab.setControlValue('ai-system1-timeout', 45678);
		const ai = (plugin.settings as PluginSettings).ai;
		expect(ai.secondaryEndpoint).toBe('http://secondary:1234');
		expect(ai.secondaryModel).toBe('secondary-model');
		expect(ai.primaryTimeoutMs).toBe(12345);
		expect(ai.secondaryTimeoutMs).toBe(23456);
		expect(ai.validatorTimeoutMs).toBe(34567);
		expect(ai.embeddingRoute).toBe('in-plugin-path');
		expect(ai.inPluginEmbeddingsEnabled).toBe(true);
		expect(ai.inPluginEmbeddingsPath).toBe('/opt/transformers');
		expect(ai.strictOutputFilterEnabled).toBe(false);
		expect(ai.system1Enabled).toBe(true);
		expect(ai.system1Endpoint).toBe('http://127.0.0.1:9999');
		expect(ai.system1TimeoutMs).toBe(45678);
		expect(tab.getControlValue('ai-secondary-endpoint')).toBe('http://secondary:1234');
		expect(tab.getControlValue('ai-primary-timeout')).toBe(12345);
		expect(tab.getControlValue('ai-embedding-route')).toBe('in-plugin-path');
		expect(tab.getControlValue('ai-system1-enabled')).toBe(true);
		const reloaded = parse(plugin.data__);
		expect(reloaded.ai.secondaryEndpoint).toBe('http://secondary:1234');
		expect(reloaded.ai.primaryTimeoutMs).toBe(12345);
		expect(reloaded.ai.embeddingRoute).toBe('in-plugin-path');
		expect(reloaded.ai.inPluginEmbeddingsPath).toBe('/opt/transformers');
		expect(reloaded.ai.strictOutputFilterEnabled).toBe(false);
		expect(reloaded.ai.system1Endpoint).toBe('http://127.0.0.1:9999');
		expect(reloaded.ai.system1TimeoutMs).toBe(45678);
	});

	it('rejects malformed new-control values without writing', async () => {
		const { plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const save = vi.spyOn(plugin, 'saveData');
		await tab.setControlValue('ai-primary-timeout', 'fast');
		await tab.setControlValue('ai-primary-timeout', Number.NaN);
		await tab.setControlValue('ai-embedding-route', 'carrier-pigeon');
		await tab.setControlValue('ai-system1-enabled', 'yes');
		await tab.setControlValue('ai-in-plugin-path', 42);
		expect(save).not.toHaveBeenCalled();
	});

	it('stores the secondary secret id only and documents reuse-primary when empty', async () => {
		const { app, plugin, tab } = makeTab({
			ai: { apiKeySecretId: 'openai-key' },
			diagnostics: {},
			thresholds: {},
		});
		const row = aiPageItems(tab).find(
			(item) => 'name' in item && item.name === 'Secondary AI provider key',
		);
		expect(row).toBeDefined();
		expect(row && 'desc' in row && typeof row.desc === 'string' ? row.desc : '').toContain(
			'reuse the primary',
		);
		// Empty secondary id is the documented reuse-primary state at the settings layer.
		expect(tab.getControlValue('ai-secondary-secret')).toBe('');
		expect(tab.getControlValue('ai-secret')).toBe('openai-key');
		app.secretStorage.setSecret('secondary-key', 'sk-secondary-value');
		await tab.setControlValue('ai-secondary-secret', '  secondary-key  ');
		expect((plugin.settings as PluginSettings).ai.secondaryApiKeySecretId).toBe('secondary-key');
		expect(tab.getControlValue('ai-secondary-secret')).toBe('secondary-key');
		expect(JSON.stringify(plugin.data__)).not.toContain('sk-secondary-value');
	});

	it('mounts a masked SecretComponent for the secondary key mirroring the primary row', () => {
		const { tab } = makeTab({
			ai: { secondaryApiKeySecretId: 'stored-secondary' },
			diagnostics: {},
			thresholds: {},
		});
		const row = findDefinition(tab, 'Secondary AI provider key');
		const render = row && 'render' in row ? row.render : undefined;
		expect(render).toBeTypeOf('function');
		if (!render) return;
		const setValue = vi.spyOn(SecretComponent.prototype, 'setValue');
		const onChange = vi.spyOn(SecretComponent.prototype, 'onChange');
		const setControlValue = vi.spyOn(tab, 'setControlValue');
		const setting = new Setting(document.body.createDiv());
		render(setting, {} as SettingGroup);
		expect(setValue).toHaveBeenCalledWith('stored-secondary');
		const callback = onChange.mock.calls[0]?.[0];
		expect(callback).toBeTypeOf('function');
		callback?.('secondary-key');
		expect(setControlValue).toHaveBeenCalledWith('ai-secondary-secret', 'secondary-key');
		callback?.(null);
		expect(setControlValue).toHaveBeenCalledWith('ai-secondary-secret', '');
	});

	it('keeps egress and token rows text-only naming every route in sentence case', () => {
		const { tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		const items = aiPageItems(tab);
		const egress = items.find((item) => 'name' in item && item.name === 'Network use');
		expect(egress).toBeDefined();
		expect(egress && 'control' in egress).toBe(false);
		expect(egress && 'render' in egress).toBe(false);
		const egressDesc = egress && 'desc' in egress && typeof egress.desc === 'string' ? egress.desc : '';
		expect(egressDesc).toContain('localhost');
		expect(egressDesc).toContain('CDN');
		expect(egressDesc).toContain('System-1');
		expect(egressDesc).toContain('endpoint you entered');
		const tokens = items.find((item) => 'name' in item && item.name === 'Token counts');
		expect(tokens).toBeDefined();
		expect(tokens && 'control' in tokens).toBe(false);
		const tokenDesc = tokens && 'desc' in tokens && typeof tokens.desc === 'string' ? tokens.desc : '';
		expect(tokenDesc).toContain('per request');
		expect(tokenDesc).toContain('No currency conversion');
	});
});

describe('persist tail (merge-on-write serialization)', () => {
	it('serializes two runs for the same deps so the second run reads the first write', async () => {
		const { enqueuePersist } = (await import('../src/settings')) as unknown as {
			enqueuePersist?: (deps: SettingsProfileDeps, run: () => Promise<void>) => Promise<void>;
		};
		expect(typeof enqueuePersist).toBe('function');
		const reads: number[] = [];
		const releases: (() => void)[] = [];
		let stored = 0;
		const deps: SettingsProfileDeps = {
			loadData: async () => ({ stored }),
			saveData: async (data) => {
				await new Promise<void>((resolve) => releases.push(resolve));
				stored = (data as { stored: number }).stored;
			},
		};
		const run = async () => {
			const raw = (await deps.loadData()) as { stored: number };
			reads.push(raw.stored);
			await deps.saveData({ stored: raw.stored + 1 });
		};
		const first = enqueuePersist!(deps, run);
		const second = enqueuePersist!(deps, run);

		await vi.waitFor(() => expect(releases).toHaveLength(1));
		// The second run has not read yet: it waits for the first save to settle.
		expect(reads).toEqual([0]);
		releases.shift()?.();
		await vi.waitFor(() => expect(releases).toHaveLength(1));
		// The second read observed the first write, so no increment is lost.
		expect(reads).toEqual([0, 1]);
		releases.shift()?.();
		await Promise.all([first, second]);
	});
});

describe('settings persistence proofs (round-trip, secret values, preset invariant)', () => {
	it('reloads every new ai leaf from the fake store after setting distinctive values through the switches', async () => {
		const first = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		await first.tab.setControlValue('ai-secondary-endpoint', 'http://reload-secondary:7777');
		await first.tab.setControlValue('ai-secondary-model', 'reload-secondary-model');
		await first.tab.setControlValue('ai-secondary-secret', 'reload-secondary-key');
		await first.tab.setControlValue('ai-primary-timeout', 31337);
		await first.tab.setControlValue('ai-secondary-timeout', 42424);
		await first.tab.setControlValue('ai-validator-timeout', 51515);
		await first.tab.setControlValue('ai-embedding-route', 'in-plugin-cdn');
		await first.tab.setControlValue('ai-in-plugin-embeddings', true);
		await first.tab.setControlValue('ai-in-plugin-path', '/reload/transformers');
		await first.tab.setControlValue('ai-strict-output-filter', false);
		await first.tab.setControlValue('ai-system1-enabled', true);
		await first.tab.setControlValue('ai-system1-endpoint', 'http://reload-system1:8888');
		await first.tab.setControlValue('ai-system1-timeout', 59606);
		// Reload from the fake store exactly as a restart would: parse the persisted payload.
		const second = makeTab(structuredClone(first.plugin.data__));
		const ai = (second.plugin.settings as PluginSettings).ai;
		expect(ai.secondaryEndpoint).toBe('http://reload-secondary:7777');
		expect(ai.secondaryModel).toBe('reload-secondary-model');
		expect(ai.secondaryApiKeySecretId).toBe('reload-secondary-key');
		expect(ai.primaryTimeoutMs).toBe(31337);
		expect(ai.secondaryTimeoutMs).toBe(42424);
		expect(ai.validatorTimeoutMs).toBe(51515);
		expect(ai.embeddingRoute).toBe('in-plugin-cdn');
		expect(ai.inPluginEmbeddingsEnabled).toBe(true);
		expect(ai.inPluginEmbeddingsPath).toBe('/reload/transformers');
		expect(ai.strictOutputFilterEnabled).toBe(false);
		expect(ai.system1Enabled).toBe(true);
		expect(ai.system1Endpoint).toBe('http://reload-system1:8888');
		expect(ai.system1TimeoutMs).toBe(59606);
		expect(second.tab.getControlValue('ai-secondary-model')).toBe('reload-secondary-model');
		expect(second.tab.getControlValue('ai-validator-timeout')).toBe(51515);
		expect(second.tab.getControlValue('ai-in-plugin-path')).toBe('/reload/transformers');
		expect(second.tab.getControlValue('ai-system1-timeout')).toBe(59606);
	});

	it('never persists a secret value or Authorization string in any saveData payload', async () => {
		const { app, plugin, tab } = makeTab({ ai: {}, diagnostics: {}, thresholds: {} });
		app.secretStorage.setSecret('openai-key', 'sk-PRIMARY-SECRET-VALUE');
		app.secretStorage.setSecret('secondary-key', 'sk-SECONDARY-SECRET-VALUE');
		const save = vi.spyOn(plugin, 'saveData');
		await tab.setControlValue('ai-secret', 'openai-key');
		await tab.setControlValue('ai-secondary-secret', 'secondary-key');
		await tab.setControlValue('ai-endpoint', 'http://localhost:11434');
		await tab.setControlValue('ai-secondary-endpoint', 'http://localhost:1234');
		await tab.setControlValue('ai-system1-enabled', true);
		expect(save).toHaveBeenCalled();
		for (const call of save.mock.calls) {
			const payload = JSON.stringify(call[0]);
			expect(payload).not.toContain('sk-PRIMARY-SECRET-VALUE');
			expect(payload).not.toContain('sk-SECONDARY-SECRET-VALUE');
			expect(payload).not.toContain('Authorization');
		}
		const persisted = plugin.data__ as { ai: { apiKeySecretId: string; secondaryApiKeySecretId: string } };
		expect(persisted.ai.apiKeySecretId).toBe('openai-key');
		expect(persisted.ai.secondaryApiKeySecretId).toBe('secondary-key');
	});

	it('never lets any profile preset write primary, secondary, or System-1 egress leaves', async () => {
		const startAi = {
			enabled: true,
			provider: 'ollama',
			endpoint: 'http://preset-primary:1111',
			model: 'preset-primary-model',
			apiKeySecretId: 'preset-primary-key',
			secondaryEndpoint: 'http://preset-secondary:2222',
			secondaryModel: 'preset-secondary-model',
			secondaryApiKeySecretId: 'preset-secondary-key',
			system1Enabled: true,
			system1Endpoint: 'http://preset-system1:3333',
			system1Model: 'preset-system1-model',
		};
		for (const preset of ['balanced', 'privacy', 'performance'] as const) {
			const { plugin } = makeTab({
				ai: structuredClone(startAi),
				diagnostics: {},
				thresholds: {},
			});
			await applySettingsProfile(plugin as unknown as SettingsProfileDeps, preset);
			const ai = (plugin.settings as PluginSettings).ai;
			expect(ai.endpoint, preset).toBe(startAi.endpoint);
			expect(ai.model, preset).toBe(startAi.model);
			expect(ai.apiKeySecretId, preset).toBe(startAi.apiKeySecretId);
			expect(ai.secondaryEndpoint, preset).toBe(startAi.secondaryEndpoint);
			expect(ai.secondaryModel, preset).toBe(startAi.secondaryModel);
			expect(ai.secondaryApiKeySecretId, preset).toBe(startAi.secondaryApiKeySecretId);
			expect(ai.system1Enabled, preset).toBe(startAi.system1Enabled);
			expect(ai.system1Endpoint, preset).toBe(startAi.system1Endpoint);
			expect(ai.system1Model, preset).toBe(startAi.system1Model);
			if (preset === 'privacy' || preset === 'balanced') {
				expect(ai.enabled, preset).toBe(false);
				expect(ai.provider, preset).toBe('disabled');
			} else {
				expect(ai.enabled, preset).toBe(true);
				expect(ai.provider, preset).toBe('ollama');
			}
		}
	});
});

