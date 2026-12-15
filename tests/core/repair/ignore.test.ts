import { describe, expect, it } from 'vitest';
import {
	IGNORE_MAX_PAIRS,
	canonicalizeEntries,
	isIgnored,
	mergePairs,
	normalizePair,
	parsePairs,
	type IgnoredPair,
} from '../../../src/core/repair/ignore';

/** A lexicographically ordered pair key for the cap tests. */
const key = (n: number) => `note-${String(n).padStart(4, '0')}.md|x.md`;
const note = (n: number) => `note-${String(n).padStart(4, '0')}.md`;

describe('normalizePair', () => {
	it('normalizes a pair to one undirected sorted key', () => {
		expect(normalizePair('b.md', 'a.md')).toEqual({ ok: true, value: 'a.md|b.md' });
		expect(normalizePair('a.md', 'b.md')).toEqual({ ok: true, value: 'a.md|b.md' });
		expect(normalizePair('notes\\b.md', 'notes//a.md')).toEqual({ ok: true, value: 'notes/a.md|notes/b.md' });
	});

	it('rejects a self-pair', () => {
		expect(normalizePair('a.md', 'a.md')).toEqual({ ok: false, error: { kind: 'self_pair', path: 'a.md' } });
		expect(normalizePair('a\\b.md', 'a/b.md')).toEqual({ ok: false, error: { kind: 'self_pair', path: 'a/b.md' } });
	});

	it('never case-folds: TFile.path is already canonical', () => {
		expect(normalizePair('B.md', 'a.md')).toEqual({ ok: true, value: 'B.md|a.md' });
	});
});

describe('mergePairs', () => {
	it('stamps a new pair with now() and stores the canonical key', () => {
		expect(mergePairs([], ['b.md|a.md'], 10, () => 100)).toEqual({
			pairs: [{ pair: 'a.md|b.md', addedAt: 100 }],
			evicted: [],
		});
	});

	it('keeps the original addedAt when a pair is re-added', () => {
		const existing: IgnoredPair[] = [{ pair: 'a.md|b.md', addedAt: 5 }];
		expect(mergePairs(existing, ['a.md|b.md'], 10, () => 99).pairs).toEqual([{ pair: 'a.md|b.md', addedAt: 5 }]);
	});

	it('sorts by pair and dedupes the added keys', () => {
		const { pairs } = mergePairs([], ['b.md|c.md', 'a.md|b.md', 'a.md|b.md'], 10, () => 1);
		expect(pairs.map((entry) => entry.pair)).toEqual(['a.md|b.md', 'b.md|c.md']);
	});

	it('evicts by ascending addedAt, not lexicographic order, and reports the evicted entry', () => {
		const existing: IgnoredPair[] = Array.from({ length: IGNORE_MAX_PAIRS }, (_, index) => ({
			pair: key(index),
			addedAt: IGNORE_MAX_PAIRS - 1 - index,
		}));
		const { pairs, evicted } = mergePairs(existing, ['zz-new.md|x.md'], IGNORE_MAX_PAIRS, () => 5000);
		expect(evicted).toEqual([{ pair: key(IGNORE_MAX_PAIRS - 1), addedAt: 0 }]);
		expect(pairs).toHaveLength(IGNORE_MAX_PAIRS);
		expect(pairs.some((entry) => entry.pair === key(0))).toBe(true);
		expect(pairs.some((entry) => entry.pair === key(IGNORE_MAX_PAIRS - 1))).toBe(false);
	});

	it('breaks addedAt ties deterministically by pair', () => {
		const existing: IgnoredPair[] = [
			{ pair: 'b.md|x.md', addedAt: 0 },
			{ pair: 'a.md|x.md', addedAt: 0 },
		];
		const { evicted } = mergePairs(existing, ['c.md|x.md'], 2, () => 0);
		expect(evicted.map((entry) => entry.pair)).toEqual(['a.md|x.md']);
	});
});

describe('isIgnored', () => {
	it('is order-independent and matches only stored pairs', () => {
		const entries = parsePairs(['b.md|a.md', 'c.md|d.md']);
		expect(isIgnored(entries, 'a.md', 'b.md')).toBe(true);
		expect(isIgnored(entries, 'b.md', 'a.md')).toBe(true);
		expect(isIgnored(entries, 'a.md', 'c.md')).toBe(false);
	});

	it('does not treat a self-pair as ignored', () => {
		expect(isIgnored(parsePairs(['a.md|b.md']), 'x.md', 'x.md')).toBe(false);
	});

	it('still matches when a synced or hand-edited list arrives unsorted', () => {
		// data.json syncs between devices and is hand-editable: the consumer must not
		// depend on the producer having sorted the list.
		const unsorted: IgnoredPair[] = [
			{ pair: 'z.md|y.md', addedAt: 1 },
			{ pair: 'c.md|d.md', addedAt: 2 },
			{ pair: 'a.md|b.md', addedAt: 3 },
		];
		expect(isIgnored(unsorted, 'b.md', 'a.md')).toBe(true);
		expect(isIgnored(unsorted, 'd.md', 'c.md')).toBe(true);
		expect(isIgnored(unsorted, 'a.md', 'z.md')).toBe(false);
	});

	it('finds entries across a large list regardless of order', () => {
		const entries = parsePairs(Array.from({ length: IGNORE_MAX_PAIRS }, (_, index) => key(index)));
		expect(isIgnored(entries, 'x.md', note(0))).toBe(true);
		expect(isIgnored(entries, note(IGNORE_MAX_PAIRS - 1), 'x.md')).toBe(true);
		expect(isIgnored(entries, 'x.md', note(1234))).toBe(true);
		expect(isIgnored(entries, 'x.md', 'missing.md')).toBe(false);
	});
});

describe('parsePairs', () => {
	it('accepts objects and legacy strings, normalizes, dedupes keeping the earliest stamp, and sorts', () => {
		const raw: unknown = [
			{ pair: 'b.md|a.md', addedAt: 5 },
			'd.md|c.md',
			'c.md|d.md',
			42,
			null,
			{ pair: 'x.md', addedAt: 1 },
			{ pair: 'a.md|b.md', addedAt: 2 },
		];
		expect(parsePairs(raw)).toEqual([
			{ pair: 'a.md|b.md', addedAt: 2 },
			{ pair: 'c.md|d.md', addedAt: 0 },
		]);
	});

	it('normalizes a hand-edited pair key into canonical order', () => {
		expect(parsePairs(['notes\\b.md|notes/a.md'])).toEqual([{ pair: 'notes/a.md|notes/b.md', addedAt: 0 }]);
	});

	it('returns an empty list for a non-array', () => {
		for (const raw of [null, undefined, 'a.md|b.md', 42, { pair: 'a.md|b.md', addedAt: 1 }]) {
			expect(parsePairs(raw)).toEqual([]);
		}
	});
});

describe('canonicalizeEntries', () => {
	it('stamps legacy strings and zero stamps from now(), keeping real stamps', () => {
		expect(
			canonicalizeEntries(['b.md|a.md', { pair: 'c.md|d.md', addedAt: 0 }, { pair: 'e.md|f.md', addedAt: 7 }], 10, () => 42),
		).toEqual([
			{ pair: 'a.md|b.md', addedAt: 42 },
			{ pair: 'c.md|d.md', addedAt: 42 },
			{ pair: 'e.md|f.md', addedAt: 7 },
		]);
	});

	it('dedupes keeping the earliest stamp', () => {
		expect(
			canonicalizeEntries(
				[
					{ pair: 'a.md|b.md', addedAt: 9 },
					{ pair: 'b.md|a.md', addedAt: 3 },
				],
				10,
				() => 42,
			),
		).toEqual([{ pair: 'a.md|b.md', addedAt: 3 }]);
	});

	it('evicts beyond the cap by ascending addedAt', () => {
		expect(
			canonicalizeEntries(
				[
					{ pair: 'a.md|x.md', addedAt: 5 },
					{ pair: 'b.md|x.md', addedAt: 1 },
				],
				1,
				() => 0,
			),
		).toEqual([{ pair: 'a.md|x.md', addedAt: 5 }]);
	});

	it('drops malformed entries and never discards the whole array', () => {
		expect(canonicalizeEntries([42, null, { pair: 1 }, 'no-separator', 'a.md|b.md'], 10, () => 1)).toEqual([
			{ pair: 'a.md|b.md', addedAt: 1 },
		]);
	});

	it('is deterministic across insertion orders', () => {
		expect(canonicalizeEntries(['b.md|a.md', 'd.md|c.md'], 10, () => 1)).toEqual(
			canonicalizeEntries(['c.md|d.md', 'a.md|b.md'], 10, () => 1),
		);
	});

	it('pins the cap constant', () => {
		expect(IGNORE_MAX_PAIRS).toBe(2000);
	});
});
