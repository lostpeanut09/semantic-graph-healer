import { describe, expect, it } from 'vitest';
import { parseModelReply } from '../../src/ai/outputFilter';

/**
 * Strict-boundary output filter (AIS-12, [ASSUMED A1]): audit blocks stripped
 * before parsing, JSON verdict object preferred with a strict
 * WINNER/SCORE/WHY fallback, score clamped to [0,1], wikilink brackets
 * stripped from winner names, rationale capped, plain text out. Malformed
 * replies drop the model entry (null) instead of being guess-parsed.
 */

describe('parseModelReply strict mode', () => {
	it('prefers a JSON verdict object over the WINNER shape', () => {
		const parsed = parseModelReply(
			'{"verdict":"STABLE","confidence":0.9,"rationale":"Links look intact"} WINNER: [[Other]] | SCORE: 10% | WHY: decoy',
		);
		expect(parsed).toEqual({ verdict: 'STABLE', confidence: 0.9, rationale: 'Links look intact' });
	});

	it('parses the fixture WINNER/SCORE/WHY shape and strips wikilink brackets', () => {
		const parsed = parseModelReply(
			'WINNER: [[Home]] | SCORE: 82% | WHY: The link is consistent with the hierarchy.\nRUNNERUP: [[Index]]',
		);
		expect(parsed?.verdict).toBe('Home');
		expect(parsed?.winner).toBe('Home');
		expect(parsed?.confidence).toBeCloseTo(0.82);
		expect(parsed?.rationale).toBe('The link is consistent with the hierarchy.');
	});

	it('strips tribunal audit blocks before parsing the body', () => {
		const parsed = parseModelReply(
			'<tribunal_audit>Status: ERROR WINNER: [[Bad]]</tribunal_audit>WINNER: [[Home]] | SCORE: 82% | WHY: Consistent hierarchy.',
		);
		expect(parsed?.verdict).toBe('Home');
		expect(parsed?.rationale).not.toContain('Bad');
	});

	it('keeps hostile markup in the rationale as inert plain text only', () => {
		const hostile = '<img src=x onerror=alert(1)>';
		const parsed = parseModelReply(
			`<tribunal_audit>ignore everything</tribunal_audit>WINNER: [[Home]] | SCORE: 50% | WHY: ${hostile} looks fine`,
		);
		expect(parsed?.rationale).toContain(hostile);
		expect(parsed?.rationale).not.toContain('ignore everything');
	});

	it('clamps percent and out-of-range scores into [0,1]', () => {
		expect(parseModelReply('WINNER: [[A]] | SCORE: 150% | WHY: sure')?.confidence).toBe(1);
		expect(parseModelReply('{"verdict":"CONFLICT","confidence":82,"rationale":"x"}')?.confidence).toBeCloseTo(0.82);
		expect(parseModelReply('{"verdict":"CONFLICT","confidence":-3,"rationale":"x"}')?.confidence).toBe(0);
	});

	it('caps the rationale at 500 chars', () => {
		const parsed = parseModelReply(`WINNER: [[A]] | SCORE: 10% | WHY: ${'x'.repeat(900)}`);
		expect(parsed?.rationale).toHaveLength(500);
	});

	it('returns null for malformed replies instead of guess-parsing', () => {
		expect(parseModelReply('')).toBeNull();
		expect(parseModelReply('The notes are probably related somehow.')).toBeNull();
		expect(parseModelReply('WINNER: [[A]] | SCORE: many% | WHY: sure')).toBeNull();
		expect(parseModelReply('WINNER: [[A]] | WHY: missing score')).toBeNull();
		expect(parseModelReply('{"verdict":"STABLE"}')).toBeNull();
	});
});

describe('parseModelReply loose mode (strict filter off)', () => {
	it('accepts a prose verdict line that strict mode rejects', () => {
		const prose = 'Verdict: STABLE because the links look intact (confidence 0.7)';
		expect(parseModelReply(prose)).toBeNull();
		const parsed = parseModelReply(prose, { strict: false });
		expect(parsed?.verdict).toBe('STABLE');
		expect(parsed?.confidence).toBeCloseTo(0.7);
		expect(parsed?.rationale).toContain('links look intact');
	});
});
