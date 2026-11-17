import { describe, it, expect } from 'vitest';

describe('smoke', () => {
	it('serves the real obsidian mock through the alias', async () => {
		const { App } = await import('obsidian');
		expect(typeof App.createConfigured__).toBe('function');
	});

	it('loads settings', async () => {
		const { DEFAULT_SETTINGS } = await import('../src/settings');
		const { parseJsonSafe, settingsSchema } = await import('../src/types');
		expect(DEFAULT_SETTINGS.ai.enabled).toBe(false);
		const result = parseJsonSafe({ ai: { provider: 'invalid' }, diagnostics: {}, thresholds: {} }, settingsSchema, DEFAULT_SETTINGS);
		expect(result.ai.provider).toBe('disabled');
	});
});
