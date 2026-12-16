import { describe, expect, it } from 'vitest';
import { DEFAULT_CONSTANTS } from '../../src/core/detection/constants';
import {
	FACT_LIMITS,
	isSecretShapedKey,
	normalizeHeadings,
	normalizeTags,
	redactSecretAssignments,
	sanitizeFrontmatter,
} from '../../src/model/noteFacts';

/**
 * The sanitizer is a security boundary: frontmatter is arbitrary user YAML, so these
 * tests assert both the formatting rules and the prototype/secret/cap guarantees.
 */

/** The null-prototype scalar record copied into a plain object for structural compares. */
const scalarsOf = (raw: unknown): Record<string, string> => ({ ...sanitizeFrontmatter(raw).scalars });

describe('sanitizeFrontmatter', () => {
	it('converts primitive scalars to strings and drops null', () => {
		const facts = sanitizeFrontmatter({ b: true, a: 'x', c: 1, d: null });
		expect(scalarsOf({ b: true, a: 'x', c: 1, d: null })).toEqual({ a: 'x', b: 'true', c: '1' });
		expect(facts.multiValueKeys).toEqual([]);
	});

	it('drops nested objects and arrays of objects', () => {
		const facts = sanitizeFrontmatter({
			nested: { x: 1 },
			list: [{ y: 2 }],
			mixed: [1, { z: 3 }, 'ok'],
		});
		expect(scalarsOf({ nested: { x: 1 }, list: [{ y: 2 }], mixed: [1, { z: 3 }, 'ok'] })).toEqual({});
		expect(facts.multiValueKeys).toEqual([{ key: 'mixed', values: ['1', 'ok'] }]);
	});

	it('routes array values to multiValueKeys and never to scalars', () => {
		const facts = sanitizeFrontmatter({ aliases: ['a', 'b'] });
		expect(Object.keys(facts.scalars)).toEqual([]);
		expect(facts.multiValueKeys).toEqual([{ key: 'aliases', values: ['a', 'b'] }]);
	});

	it('skips dangerous keys and never pollutes the global prototype', () => {
		const raw: unknown = JSON.parse(
			'{"__proto__": {"polluted": true}, "constructor": {"x": 1}, "prototype": {"y": 2}, "safe": "ok"}',
		);
		const facts = sanitizeFrontmatter(raw);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(Object.keys(facts.scalars)).toEqual(['safe']);
		expect(facts.multiValueKeys).toEqual([]);
	});

	it('skips the position key Obsidian injects', () => {
		expect(scalarsOf({ position: { start: 0 }, note: 'x' })).toEqual({ note: 'x' });
	});

	it('caps the number of keys it keeps', () => {
		const many: Record<string, number> = {};
		for (let i = 0; i < 150; i += 1) many[`k${String(i).padStart(3, '0')}`] = i;
		const facts = sanitizeFrontmatter(many);
		// The literal cap (not FACT_LIMITS) so this pins the behavior independently of the constant.
		expect(Object.keys(facts.scalars)).toHaveLength(100);
		// Sorted code-unit order: the kept keys are the first 100, not an arbitrary subset.
		const keys = Object.keys(facts.scalars);
		expect(keys[0]).toBe('k000');
		expect(keys[keys.length - 1]).toBe('k099');
	});

	it('caps array values and string length', () => {
		const facts = sanitizeFrontmatter({
			long: 'x'.repeat(1000),
			many: Array.from({ length: 1000 }, (_, i) => `v${i}`),
		});
		expect(facts.scalars.long).toHaveLength(FACT_LIMITS.maxStringLength);
		expect(facts.multiValueKeys).toEqual([
			{ key: 'many', values: Array.from({ length: FACT_LIMITS.maxValuesPerKey }, (_, i) => `v${i}`) },
		]);
	});

	it('caps a megabyte array to the value limit', () => {
		const megabyte = 'x'.repeat(1024 * 1024).split('');
		const facts = sanitizeFrontmatter({ huge: megabyte });
		expect(facts.multiValueKeys).toHaveLength(1);
		expect(facts.multiValueKeys[0]?.values).toHaveLength(FACT_LIMITS.maxValuesPerKey);
		expect(facts.multiValueKeys[0]?.values.every((value) => value.length === 1)).toBe(true);
	});

	it('redacts secret-shaped keys', () => {
		expect(
			scalarsOf({
				apiKey: 'sk-test',
				api_key: 'x',
				token: 't',
				mySecret: 's',
				password: 'p',
				model: 'm',
			}),
		).toEqual({
			apiKey: '[redacted]',
			api_key: '[redacted]',
			token: '[redacted]',
			mySecret: '[redacted]',
			password: '[redacted]',
			model: 'm',
		});
	});

	it('redacts secret-shaped keys in both scalar and list form', () => {
		const facts = sanitizeFrontmatter({
			apiKey: ['sk-array-secret', 'sk-second'],
			tokens: ['t1'],
			aliases: ['a'],
		});
		expect(facts.multiValueKeys).toEqual([
			{ key: 'aliases', values: ['a'] },
			{ key: 'apiKey', values: ['[redacted]'] },
			{ key: 'tokens', values: ['[redacted]'] },
		]);
		expect(JSON.stringify(facts)).not.toContain('sk-array-secret');
		expect(JSON.stringify(facts)).not.toContain('t1');
	});

	it('truncates key names so a huge key cannot cross the boundary', () => {
		const facts = sanitizeFrontmatter({ ['k'.repeat(5000)]: 'v' });
		const keys = Object.keys(facts.scalars);
		expect(keys).toHaveLength(1);
		expect(keys[0]).toHaveLength(FACT_LIMITS.maxStringLength);
	});

	it('dedupes entries whose truncated keys collide', () => {
		const shared = 'z'.repeat(FACT_LIMITS.maxStringLength);
		const facts = sanitizeFrontmatter({ [`${shared}-a`]: '1', [`${shared}-b`]: '2' });
		expect(Object.keys(facts.scalars)).toEqual([shared]);
	});

	it('returns a prototype-free scalar record', () => {
		const facts = sanitizeFrontmatter({ a: 'x' });
		expect(Object.getPrototypeOf(facts.scalars)).toBeNull();
		expect('toString' in facts.scalars).toBe(false);
	});

	it('processes keys in code-unit order', () => {
		const facts = sanitizeFrontmatter({ b: 1, a: 2, C: 3, arr: ['z'] });
		expect(Object.keys(facts.scalars)).toEqual(['C', 'a', 'b']);
		expect(facts.multiValueKeys.map((entry) => entry.key)).toEqual(['arr']);
	});

	it('returns empty facts for non-object input', () => {
		for (const raw of ['not an object', null, undefined, 42, ['a']]) {
			const facts = sanitizeFrontmatter(raw);
			expect(Object.keys(facts.scalars)).toEqual([]);
			expect(facts.multiValueKeys).toEqual([]);
		}
	});

	it('mirrors the detection constants so the two can never drift', () => {
		expect(FACT_LIMITS).toEqual(DEFAULT_CONSTANTS.factLimits);
	});
});

describe('isSecretShapedKey', () => {
	it('matches the same shapes the sanitizer redacts', () => {
		expect(isSecretShapedKey('apiKey')).toBe(true);
		expect(isSecretShapedKey('api_key')).toBe(true);
		expect(isSecretShapedKey('github_token')).toBe(true);
		expect(isSecretShapedKey('password')).toBe(true);
		expect(isSecretShapedKey('aliases')).toBe(false);
	});
});

describe('normalizeTags', () => {
	it('strips hashes, dedupes, sorts and drops empties', () => {
		expect(normalizeTags(['#a/b', 'a/b', '#Moc', ''])).toEqual(['Moc', 'a/b']);
	});

	it('dedupes case-sensitively', () => {
		expect(normalizeTags(['#moc', '#Moc', '#moc'])).toEqual(['Moc', 'moc']);
	});

	it('returns an empty list for no tags', () => {
		expect(normalizeTags([])).toEqual([]);
	});

	it('pins the heading cap beside the other fact limits', () => {
		expect(FACT_LIMITS.maxHeadings).toBe(50);
	});

	it('caps the tag count and each tag length (IN-07)', () => {
		const many = Array.from({ length: 500 }, (_, position) => `t${String(position).padStart(3, '0')}`);
		const normalized = normalizeTags(many);
		expect(normalized).toHaveLength(FACT_LIMITS.maxTags);
		expect(normalized[0]).toBe('t000');
		expect(normalizeTags(['x'.repeat(1000)])[0]).toHaveLength(FACT_LIMITS.maxStringLength);
	});
});

describe('normalizeHeadings', () => {
	it('keeps names only in document order, deduped without sorting', () => {
		expect(
			normalizeHeadings([
				{ heading: 'Zebra', level: 1 },
				{ heading: 'Alpha', level: 2 },
				{ heading: 'Zebra', level: 3 },
				{ heading: '  Beta  ', level: 1 },
			]),
		).toEqual(['Zebra', 'Alpha', 'Beta']);
	});

	it('caps at 50 entries and truncates each name to 200 chars', () => {
		const many = Array.from({ length: 80 }, (_, i) => ({ heading: `H${i}`, level: 1 }));
		const normalized = normalizeHeadings([{ heading: 'x'.repeat(500), level: 1 }, ...many]);
		expect(normalized).toHaveLength(50);
		expect(normalized[0]).toHaveLength(200);
		expect(normalized[1]).toBe('H0');
	});

	it('drops malformed entries per-entry without touching siblings', () => {
		const malformed = [
			{ heading: 'Good', level: 1 },
			{ heading: 42, level: 1 },
			{ heading: 'Negative', level: -1 },
			null,
			{ heading: '', level: 2 },
			{ heading: 'Also good', level: 3 },
		] as unknown as { heading: string; level: number }[];
		expect(normalizeHeadings(malformed)).toEqual(['Good', 'Also good']);
		expect(normalizeHeadings([])).toEqual([]);
	});

	it('redacts secret-shaped assignments inside heading text', () => {
		const normalized = normalizeHeadings([
			{ heading: 'OAuth token: sk-live-12345', level: 2 },
			{ heading: 'Token handling guide', level: 1 },
			{ heading: 'apiKey=hunter2', level: 1 },
			{ heading: 'Password rotation policy', level: 1 },
		]);
		expect(normalized).toEqual([
			'OAuth token: [redacted]',
			'Token handling guide',
			'apiKey=[redacted]',
			'Password rotation policy',
		]);
		expect(normalized.join(' ')).not.toContain('sk-live-12345');
		expect(normalized.join(' ')).not.toContain('hunter2');
	});

	it('shares the redaction policy with free-text excerpts', () => {
		expect(redactSecretAssignments('my secret is x but password: p1 and token=t1 end')).toBe(
			'my secret is x but password: [redacted] and token=[redacted] end',
		);
		expect(redactSecretAssignments('ordinary prose about tokens and passwords in general')).toBe(
			'ordinary prose about tokens and passwords in general',
		);
	});
});
