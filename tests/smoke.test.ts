import { describe, it, expect } from 'vitest';

describe('smoke', () => {
	it('serves the real obsidian mock through the alias', async () => {
		const { App } = await import('obsidian');
		expect(typeof App.createConfigured__).toBe('function');
	});

	it('loads settings', async () => {
		const { DEFAULT_SETTINGS, validateSettings } = await import('../src/settings');
		expect(DEFAULT_SETTINGS.ai.enabled).toBe(false);
		const result = validateSettings({ ai: { provider: 'invalid' } });
		expect(result.ai.provider).toBe('disabled');
	});
});
