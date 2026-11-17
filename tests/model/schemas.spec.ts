import { describe, it, expect, vi } from 'vitest';
import {
	AI_PROVIDERS,
	edgeCandidateSchema,
	parseJsonSafe,
	settingsSchema,
	typedEdgeSchema,
} from '../../src/model/schemas';

/** Defaults produced by the schema's per-leaf `.catch()` leaves. */
const FALLBACK = settingsSchema.parse({ ai: {}, diagnostics: {}, thresholds: {} });

const edgeAt = (confidence: number) => ({
	source: 'notes/a.md',
	target: 'notes/b.md',
	kind: 'explicit',
	confidence,
	linktext: '[[b]]',
	provenance: 'body',
	resolved: true,
});

describe('Zod boundary schemas', () => {
	describe('parseJsonSafe', () => {
		it('recovers a corrupt settings string to the fallback', () => {
			const onError = vi.fn();
			const result = parseJsonSafe('{ not json', settingsSchema, FALLBACK, onError);
			expect(result).toEqual(FALLBACK);
			expect(onError).toHaveBeenCalledTimes(1);
		});

		it('falls back for a non-object input', () => {
			expect(parseJsonSafe(42, settingsSchema, FALLBACK)).toEqual(FALLBACK);
		});

		it('recovers per-leaf garbage while keeping the other leaves at their defaults', () => {
			const result = parseJsonSafe(
				{ ai: { provider: 'bogus' }, diagnostics: {}, thresholds: {} },
				settingsSchema,
				FALLBACK,
			);
			expect(result.ai.provider).toBe('disabled');
			expect(result.ai.enabled).toBe(FALLBACK.ai.enabled);
			expect(result.ai.endpoint).toBe(FALLBACK.ai.endpoint);
			expect(result.diagnostics).toEqual(FALLBACK.diagnostics);
			expect(result.thresholds).toEqual(FALLBACK.thresholds);
		});

		it('strips unknown keys instead of rejecting the object', () => {
			const result = parseJsonSafe(
				{ ai: {}, diagnostics: {}, thresholds: {}, futureField: 1 },
				settingsSchema,
				FALLBACK,
			);
			expect(result).not.toHaveProperty('futureField');
		});

		it('defaults apiKeySecretId to an empty string', () => {
			const result = parseJsonSafe({ ai: {}, diagnostics: {}, thresholds: {} }, settingsSchema, FALLBACK);
			expect(result.ai.apiKeySecretId).toBe('');
		});

		it('defaults fallbackKey and fallbackSeed to null', () => {
			const result = parseJsonSafe({ ai: {}, diagnostics: {}, thresholds: {} }, settingsSchema, FALLBACK);
			expect(result.ai.fallbackKey).toBeNull();
			expect(result.ai.fallbackSeed).toBeNull();
		});

		it('carries no plaintext apiKey field', () => {
			const result = parseJsonSafe({ ai: {}, diagnostics: {}, thresholds: {} }, settingsSchema, FALLBACK);
			expect(result.ai).not.toHaveProperty('apiKey');
		});
	});

	describe('AI_PROVIDERS', () => {
		it.each(AI_PROVIDERS)('accepts provider %s', (provider) => {
			const result = parseJsonSafe(
				{ ai: { provider }, diagnostics: {}, thresholds: {} },
				settingsSchema,
				FALLBACK,
			);
			expect(result.ai.provider).toBe(provider);
		});
	});

	describe('typedEdgeSchema confidence bound (REP-17)', () => {
		it('accepts confidence exactly 0.0', () => {
			expect(typedEdgeSchema.safeParse(edgeAt(0.0)).success).toBe(true);
		});
		it('accepts confidence exactly 1.0', () => {
			expect(typedEdgeSchema.safeParse(edgeAt(1.0)).success).toBe(true);
		});
		it('rejects confidence -0.001', () => {
			expect(typedEdgeSchema.safeParse(edgeAt(-0.001)).success).toBe(false);
		});
		it('rejects confidence 1.001', () => {
			expect(typedEdgeSchema.safeParse(edgeAt(1.001)).success).toBe(false);
		});
	});

	describe('edgeCandidateSchema', () => {
		it('accepts a body candidate with no provenanceKey', () => {
			expect(edgeCandidateSchema.safeParse({ link: 'b', original: '[[b]]', provenance: 'body' }).success).toBe(true);
		});
		it('accepts a frontmatter candidate with a provenanceKey', () => {
			expect(
				edgeCandidateSchema.safeParse({ link: 'b', original: '[[b]]', provenance: 'frontmatter', provenanceKey: 'up' }).success,
			).toBe(true);
		});
		it('rejects a numeric link', () => {
			expect(edgeCandidateSchema.safeParse({ link: 42, original: 'x', provenance: 'body' }).success).toBe(false);
		});
	});
});
