import { describe, it, expect } from 'vitest';
import { DEFAULT_SETTINGS, parseJsonSafe, settingsSchema } from '../../src/types';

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
