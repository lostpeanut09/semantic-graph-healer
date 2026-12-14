import { App, PluginSettingTab, SettingDefinitionItem, Plugin, SecretComponent } from 'obsidian';
import { KeychainService } from './services/keychainService';
import { IGNORE_MAX_PAIRS, canonicalizeEntries } from './core/repair/ignore';
import { PluginSettings, DEFAULT_SETTINGS, AI_PROVIDERS } from './types';

export { DEFAULT_SETTINGS };

/**
 * Declarative settings tab (API 1.13+): the controls read and write plugin settings through
 * getControlValue/setControlValue, and each save merges into the raw data.json so unknown
 * top-level keys survive.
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
				// D-12: text-only disclosure (SettingDefinitionEmpty). No control key means no
				// settings key is written, so nothing can be stripped from data.json on load and
				// the row always renders. The live "Install X to enable Y" wording is the
				// CapabilityMatrix.gate() Notice; the full disclosure section ships in Phase 9.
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
				desc: 'Keep the analysis index in this device\u2019s IndexedDB across reloads',
				control: {
					type: 'toggle',
					key: 'persist-index',
				},
			},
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
		];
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
			default:
				return undefined;
		}
	}

	override async setControlValue(key: string, value: unknown): Promise<void> {
		const current = this.plugin.settings as PluginSettings | undefined;
		if (!current) return;
		// Copy before editing: `current` may alias `DEFAULT_SETTINGS`, which is shared and must
		// never be mutated in place.
		const next: PluginSettings = {
			ai: { ...current.ai },
			diagnostics: { ...current.diagnostics },
			thresholds: { ...current.thresholds },
			repair: { ignoredPairs: [...current.repair.ignoredPairs] },
		};
		switch (key) {
			case 'ai-enabled':
				if (typeof value !== 'boolean') return;
				next.ai.enabled = value;
				break;
			case 'ai-provider': {
				if (typeof value !== 'string') return;
				const prov = AI_PROVIDERS.find((p) => p === value);
				if (!prov) return;
				next.ai.provider = prov;
				break;
			}
			case 'ai-endpoint':
				if (typeof value !== 'string') return;
				next.ai.endpoint = value;
				break;
			case 'ai-model':
				if (typeof value !== 'string') return;
				next.ai.model = value;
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
				break;
			}
			case 'worker-threshold': {
				// T-04-15: a hand-edited data.json (or a bad control payload) must never reach the
				// scheduling math - only a finite, non-negative number is accepted, rounded.
				if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return;
				next.thresholds.workerThreshold = Math.round(value);
				break;
			}
			case 'max-batch-size': {
				if (typeof value !== 'number' || !Number.isFinite(value)) return;
				next.thresholds.maxBatchSize = Math.min(2000, Math.max(1, Math.round(value)));
				break;
			}
			case 'persist-index':
				if (typeof value !== 'boolean') return;
				next.thresholds.persistIndex = value;
				break;
			case 'repair-ignored-pairs': {
				// The control hands back persisted or legacy shapes: one canonicalizer
				// validates, normalizes, stamps, dedupes, sorts and caps them.
				if (!Array.isArray(value)) return;
				next.repair = { ignoredPairs: canonicalizeEntries(value, IGNORE_MAX_PAIRS, this.now) };
				break;
			}
			default:
				// An unhandled key must not rewrite data.json.
				return;
		}
		const raw: unknown = await this.plugin.loadData();
		const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
		// Merge into the raw file so unrecognized top-level keys survive the save.
		await this.plugin.saveData({
			...base,
			ai: next.ai,
			diagnostics: next.diagnostics,
			thresholds: next.thresholds,
			repair: next.repair,
		});
		this.plugin.settings = next;
	}
}
