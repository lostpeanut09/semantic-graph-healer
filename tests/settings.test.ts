import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Plugin } from 'obsidian';
import { describe, it, expect } from 'vitest';
import { SemanticGraphHealerSettingTab } from '../src/settings';
import { AI_PROVIDERS, DEFAULT_SETTINGS, parseJsonSafe, settingsSchema } from '../src/types';
import { createConfiguredApp, createManifest } from './conftest';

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

const definitions = () => {
	const app = createConfiguredApp();
	const tab = new SemanticGraphHealerSettingTab(app, new TestPlugin(app, createManifest()));
	return tab.getSettingDefinitions();
};

describe('declarative settings disclosure', () => {
	it('exposes a declarative secret control keyed to ai-secret', () => {
		const rows = definitions();
		const secret = rows.find((row) => 'control' in row && row.control?.type === 'secret');
		expect(secret).toBeDefined();
		expect(secret && 'control' in secret && secret.control?.key).toBe('ai-secret');
	});

	it('keeps the Optional dependencies row text-only so no key can be stripped on load', () => {
		const row = definitions().find((item) => 'name' in item && item.name === 'Optional dependencies');
		expect(row).toBeDefined();
		expect(row && 'control' in row).toBe(false);
	});

	it('pins the manifest floor to the version that legalizes the secret control', () => {
		const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'manifest.json'), 'utf8')) as {
			minAppVersion: string;
			isDesktopOnly: boolean;
		};
		expect(manifest.minAppVersion).toBe('1.13.2');
		expect(manifest.isDesktopOnly).toBe(true);
	});
});
