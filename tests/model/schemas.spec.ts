import { describe, it, expect, vi } from 'vitest';
import {
	AI_PROVIDERS,
	cachedMetadataShapeSchema,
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

		it('recovers a non-object section without discarding the other sections', () => {
			const result = parseJsonSafe(
				{ ai: null, diagnostics: { autoRunOnOpen: false }, thresholds: { maxOrphanLinks: 9 } },
				settingsSchema,
				FALLBACK,
			);
			expect(result.ai).toEqual(FALLBACK.ai);
			expect(result.diagnostics.autoRunOnOpen).toBe(false);
			expect(result.thresholds.maxOrphanLinks).toBe(9);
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

		it('defaults fallbackKeys to an empty map and fallbackSeed to null', () => {
			const result = parseJsonSafe({ ai: {}, diagnostics: {}, thresholds: {} }, settingsSchema, FALLBACK);
			expect(result.ai.fallbackKeys).toEqual({});
			expect(result.ai.fallbackSeed).toBeNull();
		});

		it('round-trips a per-id fallback record map', () => {
			const result = settingsSchema.parse({
				ai: { fallbackKeys: { 'ai-provider-key': 'sghk1:AAAA' } },
				diagnostics: {},
				thresholds: {},
			});
			expect(Object.keys(result.ai.fallbackKeys)).toEqual(['ai-provider-key']);
			expect(result.ai.fallbackKeys['ai-provider-key']).toBe('sghk1:AAAA');
		});

		it('keeps the good fallback records when one entry is malformed', () => {
			const result = settingsSchema.parse({
				ai: { fallbackKeys: { 'ai-provider-key': 'sghk1:AAAA', 'bad-id': 42 } },
				diagnostics: {},
				thresholds: {},
			});
			expect(result.ai.fallbackKeys).toEqual({ 'ai-provider-key': 'sghk1:AAAA' });
		});

		it('recovers a non-object fallbackKeys to an empty map', () => {
			for (const bad of [null, 'not-a-map', ['sghk1:AAAA']]) {
				const result = settingsSchema.parse({
					ai: { fallbackKeys: bad },
					diagnostics: { autoRunOnOpen: false },
					thresholds: { maxOrphanLinks: 9 },
				});
				expect(result.ai.fallbackKeys).toEqual({});
				expect(result.diagnostics.autoRunOnOpen).toBe(false);
				expect(result.thresholds.maxOrphanLinks).toBe(9);
			}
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

	describe('repair ignore-list section (REP-07)', () => {
		it('defaults ignoredPairs to an empty list', () => {
			expect(FALLBACK.repair).toEqual({ ignoredPairs: [], learnedWeights: {} });
		});

		it('recovers a non-array ignoredPairs without discarding the other sections', () => {
			const result = settingsSchema.parse({
				ai: { provider: 'openai' },
				repair: { ignoredPairs: 'bogus' },
				thresholds: { maxOrphanLinks: 9 },
			});
			expect(result.repair).toEqual({ ignoredPairs: [], learnedWeights: {} });
			expect(result.ai.provider).toBe('openai');
			expect(result.thresholds.maxOrphanLinks).toBe(9);
		});

		it('keeps every valid entry and drops only the invalid elements', () => {
			const result = settingsSchema.parse({
				repair: {
					ignoredPairs: ['a.md|b.md', { pair: 'c.md|d.md', addedAt: 5 }, 42, null, { pair: 7, addedAt: 1 }],
				},
			});
			expect(result.repair).toEqual({
				ignoredPairs: [
					{ pair: 'a.md|b.md', addedAt: 0 },
					{ pair: 'c.md|d.md', addedAt: 5 },
				],
				learnedWeights: {},
			});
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

	describe('typedEdgeSchema provenance (Q-C integration literal)', () => {
		it('accepts the additive integration provenance and round-trips through JSON', () => {
			const parsed = typedEdgeSchema.safeParse({
				...edgeAt(1),
				provenance: 'integration',
				provenanceKey: 'up',
			});
			expect(parsed.success).toBe(true);
			if (!parsed.success) return;
			expect(typedEdgeSchema.safeParse(JSON.parse(JSON.stringify(parsed.data))).success).toBe(true);
		});
		it('still rejects an unknown provenance literal', () => {
			expect(typedEdgeSchema.safeParse({ ...edgeAt(1), provenance: 'breadcrumbs' }).success).toBe(false);
		});
		it('keeps edgeCandidateSchema limited to body/frontmatter/embed', () => {
			expect(
				edgeCandidateSchema.safeParse({ link: 'b', original: '[[b]]', provenance: 'integration' })
					.success,
			).toBe(false);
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

	describe('cachedMetadataShapeSchema (WR-07)', () => {
		it('accepts an empty cache because every link array is optional (P6)', () => {
			expect(cachedMetadataShapeSchema.safeParse({}).success).toBe(true);
		});
		it('accepts a well-formed reference array', () => {
			expect(cachedMetadataShapeSchema.safeParse({ links: [{ link: 'a', original: '[[a]]' }] }).success).toBe(true);
		});
		it('strips an unknown top-level key', () => {
			const result = cachedMetadataShapeSchema.safeParse({ futureField: 1 });
			expect(result.success).toBe(true);
			if (result.success) expect(result.data).not.toHaveProperty('futureField');
		});
		it('rejects a non-array links value', () => {
			expect(cachedMetadataShapeSchema.safeParse({ links: {} }).success).toBe(false);
		});
		it('rejects a null link element', () => {
			expect(cachedMetadataShapeSchema.safeParse({ links: [null] }).success).toBe(false);
		});
		it('rejects a frontmatter link missing key', () => {
			expect(cachedMetadataShapeSchema.safeParse({ frontmatterLinks: [{ link: 'a', original: '[[a]]' }] }).success).toBe(
				false,
			);
		});
	});
});
