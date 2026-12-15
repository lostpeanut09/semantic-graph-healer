import { App, Notice, PluginSettingTab, SettingDefinitionItem, Plugin, SecretComponent } from 'obsidian';
import { KeychainService } from './services/keychainService';
import type { RepairService } from './services/repairService';
import { IGNORE_MAX_PAIRS, canonicalizeEntries, parsePairs } from './core/repair/ignore';
import { canonicalizeLearnedWeights } from './core/repair/learning';

/** Mirrors the planner/schema tag-propagation defaults (this file stays off the planner import). */
const DEFAULT_TAG_EXCLUSIONS: readonly string[] = ['moc', 'index', 'dashboard'];
import {
	PluginSettings,
	DEFAULT_SETTINGS,
	AI_PROVIDERS,
	PROFILE_IDS,
	parseJsonSafe,
	settingsSchema,
} from './types';

export { DEFAULT_SETTINGS };

/**
 * Declarative settings tab (API 1.13+): the controls read and write plugin settings through
 * getControlValue/setControlValue, and each save merges into the raw data.json so unknown
 * top-level keys survive. Controls are grouped into sub-pages (VIW-06); every control key is
 * unchanged from the pre-re-scope flat layout, so stored locations round-trip exactly.
 */
export class SemanticGraphHealerSettingTab extends PluginSettingTab {
	declare plugin: Plugin;

	constructor(
		app: App,
		plugin: Plugin,
		private readonly keychain: KeychainService,
		private readonly now: () => number = () => Date.now(),
	) {
		super(app, plugin);
	}

	override getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				type: 'page',
				name: 'Profile',
				desc: 'Choose a preset bundle. Manual edits are recorded as overrides on a custom profile.',
				displayValue: () =>
					(this.plugin.settings as PluginSettings | undefined)?.profile?.active ?? 'balanced',
				items: [
					{
						name: 'Active profile',
						desc: 'Named preset bundle applied atomically to the profiled controls. Choosing a preset applies it immediately.',
						control: {
							type: 'dropdown',
							key: 'profile-active',
							options: {
								balanced: 'Balanced',
								privacy: 'Privacy',
								performance: 'Performance',
								custom: 'Custom',
							},
						},
					},
				],
			},
			{
				type: 'page',
				name: 'Analysis',
				desc: 'Detection and scoring defaults.',
				items: [
					{
						// Diagnostics leaves stay schema-only with no live consumer this phase (pinned
						// decision): a text row states that honestly instead of surfacing dead toggles.
						name: 'Automatic diagnostics',
						desc: 'Detection runs automatically when the dashboard opens, using the default score threshold. These values are managed automatically and have no separate controls.',
					},
				],
			},
			{
				type: 'page',
				name: 'Repair',
				desc: 'Repair suggestions, ignored pairs, learned weights, and tag propagation.',
				items: [
					{
						// REP-07: the permanent ignore list is synced settings, so the row only
						// reports its size and clears it through the same merge-on-write path.
						name: 'Ignored note pairs',
						desc: 'Note pairs excluded from repair suggestions. Stored in data.json and synced across devices.',
						render: (setting) => {
							const pairs = (this.plugin.settings as PluginSettings | undefined)?.repair.ignoredPairs ?? [];
							setting.setDesc(
								`${pairs.length} of ${IGNORE_MAX_PAIRS} ignored. Note pairs excluded from repair suggestions; stored in data.json and synced.`,
							);
							setting.addButton((button) =>
								button
									.setButtonText('Clear')
									.setDisabled(pairs.length === 0)
									.onClick(() => {
										void this.setControlValue('repair-ignored-pairs', []);
									}),
							);
						},
					},
					{
						// REP-12: learned weights are synced settings, so the row only
						// reports its size and resets through the same merge-on-write path.
						name: 'Learned suggestion weights',
						desc: 'Weights learned from accepted and ignored suggestions. Stored in data.json and synced across devices.',
						render: (setting) => {
							const weights = (this.plugin.settings as PluginSettings | undefined)?.repair.learnedWeights ?? {};
							const count = Object.keys(weights).length;
							setting.setDesc(
								`${count} learned weight${count === 1 ? '' : 's'} adjust suggestion ordering and the batch gate. Stored in data.json and synced.`,
							);
							setting.addButton((button) =>
								button
									.setButtonText('Reset')
									.setDisabled(count === 0)
									.onClick(() => {
										void this.resetLearnedWeights();
									}),
							);
						},
					},
					{
						// REP-09: the coverage threshold gates downward tag propagation at
						// plan time; persisted through the merge-on-write patch path.
						name: 'Tag propagation coverage threshold',
						desc: 'Minimum share of a parent note’s children already carrying a tag before it propagates to the rest (0.8 default).',
						control: {
							type: 'number',
							key: 'repair-tag-threshold',
						},
					},
					{
						// REP-09: exclusions match TAG VALUES by substring (never the
						// parent path/name); comma-separated, persisted the same way.
						name: 'Tag propagation exclusions',
						desc: 'Comma-separated tag substrings never propagated to children (moc, index, dashboard by default).',
						control: {
							type: 'text',
							key: 'repair-tag-exclusions',
						},
					},
				],
			},
			{
				type: 'page',
				name: 'AI & privacy',
				desc: 'AI provider connection and key storage.',
				items: [
					{
						name: 'Enable AI diagnostics',
						desc: 'Use local or remote AI to analyze semantic relationships',
						control: {
							type: 'toggle',
							key: 'ai-enabled',
						},
					},
					{
						name: 'AI Provider',
						desc: 'Choose how to connect to an AI model',
						control: {
							type: 'dropdown',
							key: 'ai-provider',
							options: {
								disabled: 'Disabled',
								ollama: 'Ollama',
								openai: 'OpenAI-compatible',
							},
						},
					},
					{
						name: 'AI Endpoint',
						desc: 'Server URL for AI API (e.g. http://localhost:11434)',
						control: {
							type: 'text',
							key: 'ai-endpoint',
						},
					},
					{
						name: 'AI Model',
						desc: 'Model identifier for the selected provider',
						control: {
							type: 'text',
							key: 'ai-model',
						},
					},
					{
						// D-12: text-only disclosure (SettingDefinitionEmpty) on the AI & privacy
						// page. No control key means no settings key is written, so nothing can be
						// stripped from data.json on load and the row always renders. The live
						// "Install X to enable Y" wording is the CapabilityMatrix.gate() Notice.
						name: 'Optional dependencies',
						desc: 'Datacore, Breadcrumbs, Smart Connections and ExcaliBrain extend diagnostics when installed. Missing dependencies never disable core features.',
					},
					{
						// D-09 / 1.13.2: the declarative secret control renders no input in Obsidian 1.15.1,
						// so the row mounts a masked SecretComponent instead. onChange yields the secret
						// NAME (never the value): settings persist that name and SecretStorage owns the
						// value. SettingDefinitionRender.render is @since 1.13.0.
						name: 'AI provider key',
						desc: 'Stored in your device keychain. The key name is saved in settings; the value never is.',
						render: (setting) => {
							const secret = new SecretComponent(this.app, setting.controlEl);
							secret
								.setValue(((this.plugin.settings as PluginSettings | undefined)?.ai.apiKeySecretId) ?? '')
								.onChange((value) => {
									void this.setControlValue('ai-secret', value ?? '');
								});
						},
					},
				],
			},
			{
				type: 'page',
				name: 'Performance',
				desc: 'Worker routing and batching.',
				items: [
					{
						// INF-11: the adaptive routing thresholds are user-tunable; 2000 / 500 / true are
						// the locked defaults (04-CONTEXT.md) and the routing module reads the same values.
						name: 'Worker threshold',
						desc: 'Note count at or above which analysis runs in the worker',
						control: {
							type: 'number',
							key: 'worker-threshold',
						},
					},
					{
						name: 'Max batch size',
						desc: 'Maximum notes per worker message during a pass',
						control: {
							type: 'number',
							key: 'max-batch-size',
						},
					},
					{
						name: 'Persist index',
						desc: 'Keep the analysis index in this device’s IndexedDB across reloads',
						control: {
							type: 'toggle',
							key: 'persist-index',
						},
					},
				],
			},
			{
				type: 'page',
				name: 'Data & export',
				desc: 'Where exports are written.',
				items: [
					{
						name: 'Export folder',
						desc: 'Folder exports are written to. Leave empty for the default plugin folder.',
						control: {
							type: 'folder',
							key: 'export-folder',
							placeholder: 'Semantic Graph Healer/exports',
						},
					},
				],
			},
		];
	}

	/**
	 * REP-12 reset (W-03-1): clears the learned-weights record in one
	 * merge-on-write, then records the reset in session history through the
	 * pinned path settings -> plugin.repairService -> SessionHistory. The
	 * optional chain covers the window before the repair pipeline is set up;
	 * the clear itself never depends on the service existing.
	 */
	private async resetLearnedWeights(): Promise<void> {
		await this.setControlValue('repair-learned-weights', {});
		(this.plugin as Plugin & { repairService?: RepairService }).repairService?.noteLearningReset(
			this.now(),
		);
	}

	override getControlValue(key: string): unknown {
		const s = this.plugin.settings as PluginSettings | undefined;
		if (!s) return undefined;
		switch (key) {
			case 'ai-enabled':
				return s.ai.enabled;
			case 'ai-provider':
				return s.ai.provider;
			case 'ai-endpoint':
				return s.ai.endpoint;
			case 'ai-model':
				return s.ai.model;
			case 'ai-secret':
				return s.ai.apiKeySecretId ?? '';
			case 'worker-threshold':
				return s.thresholds.workerThreshold;
			case 'max-batch-size':
				return s.thresholds.maxBatchSize;
			case 'persist-index':
				return s.thresholds.persistIndex;
			case 'repair-ignored-pairs':
				return s.repair.ignoredPairs;
			case 'repair-learned-weights':
				return s.repair.learnedWeights;
			case 'repair-tag-threshold':
				return s.repair.tagPropagation?.threshold ?? 0.8;
			case 'repair-tag-exclusions':
				return (s.repair.tagPropagation?.exclusions ?? DEFAULT_TAG_EXCLUSIONS).join(', ');
			case 'profile-active':
				return s.profile?.active ?? 'balanced';
			case 'export-folder':
				return s.profile?.exportFolder ?? '';
			default:
				return undefined;
		}
	}

	override async setControlValue(key: string, value: unknown): Promise<void> {
		const current = this.plugin.settings as PluginSettings | undefined;
		if (!current) return;
		// Copy before editing: `current` may alias `DEFAULT_SETTINGS`, which is shared and must
		// never be mutated in place.
		const next: PluginSettings = structuredClone(current);
		// A settings object parsed before the profile section existed still gets profile leaves.
		next.profile = next.profile ?? structuredClone(DEFAULT_SETTINGS.profile);
		// The one field this control changes: only it is merged into the raw data.json, so
		// a concurrent Sync change to the same section (or any other) is never clobbered.
		let patch: { section: 'ai' | 'diagnostics' | 'thresholds' | 'repair' | 'profile'; values: Record<string, unknown> } | null =
			null;
		switch (key) {
			case 'ai-enabled':
				if (typeof value !== 'boolean') return;
				next.ai.enabled = value;
				patch = { section: 'ai', values: { enabled: value } };
				break;
			case 'ai-provider': {
				if (typeof value !== 'string') return;
				const prov = AI_PROVIDERS.find((p) => p === value);
				if (!prov) return;
				next.ai.provider = prov;
				patch = { section: 'ai', values: { provider: prov } };
				break;
			}
			case 'ai-endpoint':
				if (typeof value !== 'string') return;
				next.ai.endpoint = value;
				patch = { section: 'ai', values: { endpoint: value } };
				break;
			case 'ai-model':
				if (typeof value !== 'string') return;
				next.ai.model = value;
				patch = { section: 'ai', values: { model: value } };
				break;
			case 'ai-secret': {
				// SecretComponent.onChange yields the secret NAME, never the value: persist the
				// reference only. SecretStorage owns the value, keyed by this name.
				if (typeof value !== 'string') return;
				const entered = value.trim();
				// An empty entry with no reference addresses no key: a stray empty onChange must
				// never touch a stored secret (the primary may be shared with other plugins).
				if (entered === '' && current.ai.apiKeySecretId === '') return;
				if (entered === '') {
					await this.keychain.clear(current.ai.apiKeySecretId);
					// Re-read after the clear: its accessor may have rewritten the settings object.
					next.ai = { ...(this.plugin.settings as PluginSettings).ai, apiKeySecretId: '' };
				} else {
					next.ai.apiKeySecretId = entered;
				}
				patch = { section: 'ai', values: { apiKeySecretId: next.ai.apiKeySecretId } };
				break;
			}
			case 'worker-threshold': {
				// T-04-15: a hand-edited data.json (or a bad control payload) must never reach the
				// scheduling math - only a finite, non-negative number is accepted, rounded.
				if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return;
				next.thresholds.workerThreshold = Math.round(value);
				patch = { section: 'thresholds', values: { workerThreshold: next.thresholds.workerThreshold } };
				break;
			}
			case 'max-batch-size': {
				if (typeof value !== 'number' || !Number.isFinite(value)) return;
				next.thresholds.maxBatchSize = Math.min(2000, Math.max(1, Math.round(value)));
				patch = { section: 'thresholds', values: { maxBatchSize: next.thresholds.maxBatchSize } };
				break;
			}
			case 'persist-index':
				if (typeof value !== 'boolean') return;
				next.thresholds.persistIndex = value;
				patch = { section: 'thresholds', values: { persistIndex: value } };
				break;
			case 'repair-ignored-pairs': {
				// The control hands back persisted or legacy shapes: one canonicalizer
				// validates, normalizes, stamps, dedupes, sorts and caps them.
				if (!Array.isArray(value)) return;
				const before = parsePairs(value).length;
				next.repair.ignoredPairs = canonicalizeEntries(value, IGNORE_MAX_PAIRS, this.now);
				const dropped = before - next.repair.ignoredPairs.length;
				// 07-CONTEXT: the oldest eviction is reported, never silent.
				if (dropped > 0) {
					new Notice(`Ignore list is full: dropped ${dropped} oldest pair(s)`);
				}
				patch = { section: 'repair', values: { ignoredPairs: next.repair.ignoredPairs } };
				break;
			}
			case 'repair-learned-weights': {
				// REP-12: the one write route for learned weights - canonicalize
				// (sparse, clamped, per-entry tolerant) and patch only this leaf
				// into the re-read raw data.json below, never a whole-object save.
				if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
				next.repair.learnedWeights = canonicalizeLearnedWeights(value);
				patch = { section: 'repair', values: { learnedWeights: next.repair.learnedWeights } };
				break;
			}
			case 'repair-tag-threshold': {
				// REP-09: only a finite coverage ratio is accepted, clamped into
				// [0, 1]; the sibling exclusions ride along so the leaf patch is whole.
				if (typeof value !== 'number' || !Number.isFinite(value)) return;
				const threshold = Math.min(1, Math.max(0, value));
				const exclusions = next.repair.tagPropagation?.exclusions ?? [...DEFAULT_TAG_EXCLUSIONS];
				next.repair.tagPropagation = { threshold, exclusions: [...exclusions] };
				patch = { section: 'repair', values: { tagPropagation: next.repair.tagPropagation } };
				break;
			}
			case 'repair-tag-exclusions': {
				// REP-09: the text control carries a comma-separated list; store the
				// canonical form (trimmed, lowercased, deduped, order preserved).
				if (typeof value !== 'string') return;
				const seen = new Set<string>();
				const exclusions: string[] = [];
				for (const part of value.split(',')) {
					const normalized = part.trim().toLowerCase();
					if (normalized.length === 0 || seen.has(normalized)) continue;
					seen.add(normalized);
					exclusions.push(normalized);
				}
				const threshold = next.repair.tagPropagation?.threshold ?? 0.8;
				next.repair.tagPropagation = { threshold, exclusions };
				patch = { section: 'repair', values: { tagPropagation: next.repair.tagPropagation } };
				break;
			}
			case 'profile-active': {
				if (typeof value !== 'string') return;
				const profileId = PROFILE_IDS.find((p) => p === value);
				if (!profileId) return;
				next.profile.active = profileId;
				patch = { section: 'profile', values: { active: profileId } };
				break;
			}
			case 'export-folder':
				if (typeof value !== 'string') return;
				next.profile.exportFolder = value;
				patch = { section: 'profile', values: { exportFolder: value } };
				break;
			default:
				// An unhandled key must not rewrite data.json.
				return;
		}
		if (patch === null) return;
		const raw: unknown = await this.plugin.loadData();
		const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
		const rawSection = base[patch.section];
		const baseSection =
			rawSection && typeof rawSection === 'object' && !Array.isArray(rawSection)
				? (rawSection as Record<string, unknown>)
				: {};
		const merged = { ...base, [patch.section]: { ...baseSection, ...patch.values } };
		await this.plugin.saveData(merged);
		// In-memory follows what was actually persisted: a concurrent external change to
		// any other field is visible instead of being overwritten by the next save.
		this.plugin.settings = parseJsonSafe(merged, settingsSchema, next);
	}
}
