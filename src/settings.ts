import { App, PluginSettingTab, SettingDefinitionItem, Plugin } from 'obsidian';
import { PluginSettings, DEFAULT_SETTINGS, parseJsonSafe, settingsSchema, AI_PROVIDERS } from './types';

export { DEFAULT_SETTINGS };

export class SemanticGraphHealerSettingTab extends PluginSettingTab {
	declare plugin: Plugin;

	constructor(app: App, plugin: Plugin) {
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
				// D-09 / 1.13.2: the declarative control lives in SecretStorage and persists only
				// the key reference; the value never reaches data.json.
				name: 'AI provider key',
				desc: 'Stored in your device keychain. The key name is saved in settings; the value never is.',
				control: {
					type: 'secret',
					key: 'ai-secret',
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
			case 'ai-secret':
				return s.ai.apiKeySecretId ?? '';
			default:
				return undefined;
		}
	}

	override async setControlValue(key: string, value: unknown): Promise<void> {
		const data = (await this.plugin.loadData()) as Record<string, unknown> | null;
		const merged = parseJsonSafe({ ...DEFAULT_SETTINGS, ...data }, settingsSchema, DEFAULT_SETTINGS);
		if (key === 'ai-enabled' && typeof value === 'boolean') {
			merged.ai = { ...merged.ai, enabled: value };
		} else if (key === 'ai-provider' && typeof value === 'string') {
			const prov = AI_PROVIDERS.find((p) => p === value);
			if (prov) merged.ai = { ...merged.ai, provider: prov };
		} else if (key === 'ai-secret' && typeof value === 'string') {
			// The declarative control persists the key; store only the reference, never a value.
			merged.ai = { ...merged.ai, apiKeySecretId: value };
		}
		await this.plugin.saveData(merged);
		this.plugin.settings = merged;
	}
}
