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
	it('scales WINNER-shape scores as percents unconditionally (1% is 0.01, not 100%)', () => {
		expect(parseModelReply('WINNER: [[A]] | SCORE: 1% | WHY: sure')?.confidence).toBeCloseTo(0.01);
		expect(parseModelReply('WINNER: [[A]] | SCORE: 85 | WHY: sure')?.confidence).toBeCloseTo(0.85);
	});

	it('ignores stray numbers and anchors the loose score to its label', () => {
		expect(parseModelReply('STABLE because 3 links were added', { strict: false })).toBeNull();
		const parsed = parseModelReply('STABLE 3 links were added (score 1%) because intact', {
			strict: false,
		});
		expect(parsed?.confidence).toBeCloseTo(0.01);
	});

	it('removes the matched score by index, keeping earlier identical numbers in the rationale', () => {
		const parsed = parseModelReply(
			'STABLE 0.7 was the count in the old note (confidence 0.7) because links intact',
			{ strict: false },
		);
		expect(parsed?.confidence).toBeCloseTo(0.7);
		expect(parsed?.rationale).toContain('0.7 was the count');
	});
	it('accepts a prose verdict line that strict mode rejects', () => {
		const prose = 'Verdict: STABLE because the links look intact (confidence 0.7)';
		expect(parseModelReply(prose)).toBeNull();
		const parsed = parseModelReply(prose, { strict: false });
		expect(parsed?.verdict).toBe('STABLE');
		expect(parsed?.confidence).toBeCloseTo(0.7);
		expect(parsed?.rationale).toContain('links look intact');
	});
});

describe('parseModelReply completion legs (10-04 Task 1)', () => {
	it('drops a JSON reply whose verdict is outside the enum', () => {
		expect(parseModelReply('{"verdict":"BANANA","confidence":0.9,"rationale":"x"}')).toBeNull();
		expect(parseModelReply('{"verdict":"MAYBE","confidence":0.9,"rationale":"x"}', { strict: false })).toBeNull();
		// Enum verdicts normalize case; winner names (WINNER shape) stay exempt above.
		expect(parseModelReply('{"verdict":"stable","confidence":0.9,"rationale":"x"}')?.verdict).toBe('STABLE');
	});

	it('drops replies missing a required field, with a non-numeric score, or an empty rationale', () => {
		expect(parseModelReply('{"verdict":"STABLE","rationale":"x"}')).toBeNull();
		expect(parseModelReply('{"verdict":"STABLE","confidence":"high","rationale":"x"}')).toBeNull();
		expect(parseModelReply('{"verdict":"STABLE","confidence":0.9,"rationale":"   "}')).toBeNull();
		expect(parseModelReply('{"verdict":"STABLE","confidence":0.9}')).toBeNull();
	});

	it('clamps 0-100 scale scores 137 and -5 into [0,1] on the JSON path', () => {
		expect(parseModelReply('{"verdict":"STABLE","confidence":137,"rationale":"x"}')?.confidence).toBe(1);
		expect(parseModelReply('{"verdict":"STABLE","confidence":-5,"rationale":"x"}')?.confidence).toBe(0);
	});

	it('treats a leading error string as no answer, never a parsed verdict (CR-01 guard)', () => {
		expect(
			parseModelReply('Status: ERROR WINNER: [[Home]] | SCORE: 82% | WHY: decoy'),
		).toBeNull();
		expect(parseModelReply('ERROR: {"verdict":"STABLE","confidence":0.9,"rationale":"x"}')).toBeNull();
	});

	it('bounds matching to a leading slice: a verdict past the bound is invisible', () => {
		const far = 'x'.repeat(9000) + 'WINNER: [[Home]] | SCORE: 82% | WHY: far away';
		expect(parseModelReply(far)).toBeNull();
		expect(parseModelReply(far, { strict: false })).toBeNull();
	});

	it('toggle OFF still requires an in-enum verdict and a numeric score', () => {
		// No numeric score anywhere: never a guessed 0.5 default.
		expect(parseModelReply('STABLE because the links look intact', { strict: false })).toBeNull();
		expect(parseModelReply('Verdict: STABLE because the links look intact', { strict: false })).toBeNull();
		// Out-of-enum prose never parses, loose or strict.
		expect(parseModelReply('BANANA confidence 0.9 because reasons', { strict: false })).toBeNull();
	});

	it('toggle OFF still strips the audit block before the bounded parse', () => {
		const parsed = parseModelReply(
			'<tribunal_audit>Verdict: CONFLICT confidence 0.1 decoy rationale</tribunal_audit>Verdict: STABLE because links intact (confidence 0.7)',
			{ strict: false },
		);
		expect(parsed?.verdict).toBe('STABLE');
		expect(parsed?.confidence).toBeCloseTo(0.7);
		expect(parsed?.rationale).not.toContain('decoy');
		expect(parsed?.rationale).not.toContain('CONFLICT');
	});
});
