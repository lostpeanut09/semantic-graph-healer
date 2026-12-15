/**
 * The permanent ignore list of note pairs: a bounded, normalized, undirected set
 * persisted in `data.json`.
 *
 * Keys are `a|b` over normalized vault-relative POSIX paths, sorted by code unit,
 * so ignoring (b, a) is the same entry as (a, b). Entries carry their insertion
 * time: the cap evicts the oldest entry, never the lexicographically first one.
 * Pure except `normalizePath`, so the settings schema and the control path share it.
 */
import { normalizePath } from 'obsidian';
import type { Result } from '../../model/errors';
import { compareCodeUnits } from '../detection/id';

/** Hard cap on the persisted list: data.json syncs, so it must stay small (T-07-13). */
export const IGNORE_MAX_PAIRS = 2000;

/** One ignored pair: the canonical `a|b` key and when it was added. */
export interface IgnoredPair {
	readonly pair: string;
	readonly addedAt: number;
}

/** Why a pair cannot be ignored. */
export type IgnoreError = { kind: 'self_pair'; path: string } | { kind: 'empty_path' };

/**
 * Canonicalizes one stored key: exactly two sides, each normalized, neither the vault
 * root nor equal to the other, joined in code-unit order. `null` means malformed.
 * Vault paths never contain `|` (Obsidian reserves it for link aliases), so the split
 * is unambiguous.
 */
function canonicalKey(key: string): string | null {
	const parts = key.split('|');
	if (parts.length !== 2) return null;
	const left = normalizePath(parts[0] ?? '');
	const right = normalizePath(parts[1] ?? '');
	if (left === right || left === '/' || right === '/') return null;
	return compareCodeUnits(left, right) <= 0 ? `${left}|${right}` : `${right}|${left}`;
}

/**
 * Canonical undirected pair as a tuple, or a typed rejection. Kept separate
 * from the joined key so callers never have to recover the sides by splitting
 * on `|` (which a path containing the separator would corrupt).
 */
export function normalizePairTuple(a: string, b: string): Result<readonly [string, string], IgnoreError> {
	const left = normalizePath(a);
	const right = normalizePath(b);
	// normalizePath maps the empty string to the vault root, which is not a note.
	if (left === '/' || right === '/') return { ok: false, error: { kind: 'empty_path' } };
	if (left === right) return { ok: false, error: { kind: 'self_pair', path: left } };
	return { ok: true, value: compareCodeUnits(left, right) <= 0 ? [left, right] : [right, left] };
}

/** Canonical undirected key for two vault paths, or a typed rejection. */
export function normalizePair(a: string, b: string): Result<string, IgnoreError> {
	const tuple = normalizePairTuple(a, b);
	if (!tuple.ok) return tuple;
	const [left, right] = tuple.value;
	return { ok: true, value: `${left}|${right}` };
}

/**
 * Sorts by pair and evicts past the cap in ascending `addedAt` order (pair order breaks
 * ties, so the outcome never depends on input order). The evicted entries are reported.
 */
function evict(
	entries: readonly IgnoredPair[],
	cap: number,
): { kept: IgnoredPair[]; evicted: IgnoredPair[] } {
	const sorted = [...entries].sort((one, two) => compareCodeUnits(one.pair, two.pair));
	const limit = Math.max(0, Math.floor(cap));
	if (sorted.length <= limit) return { kept: sorted, evicted: [] };
	const oldest = [...sorted].sort(
		(one, two) => one.addedAt - two.addedAt || compareCodeUnits(one.pair, two.pair),
	);
	const evicted = oldest.slice(0, sorted.length - limit);
	const dropped = new Set(evicted.map((entry) => entry.pair));
	return { kept: sorted.filter((entry) => !dropped.has(entry.pair)), evicted };
}

/** Merges new pair keys into the list, stamping and evicting; reports evictions. */
export function mergePairs(
	existing: readonly IgnoredPair[],
	addedKeys: readonly string[],
	cap: number,
	now: () => number,
): { pairs: IgnoredPair[]; evicted: IgnoredPair[] } {
	const byPair = new Map<string, number>();
	for (const entry of existing) {
		const key = canonicalKey(entry.pair);
		if (key === null) continue;
		const stamp = Number.isFinite(entry.addedAt) ? Math.max(0, entry.addedAt) : 0;
		const previous = byPair.get(key);
		if (previous === undefined || stamp < previous) byPair.set(key, stamp);
	}
	for (const rawKey of addedKeys) {
		const key = canonicalKey(rawKey);
		// Re-adding keeps the original stamp: an ignore is permanent until evicted.
		if (key !== null && !byPair.has(key)) byPair.set(key, now());
	}
	const entries = [...byPair.entries()].map(([pair, addedAt]) => ({ pair, addedAt }));
	const { kept, evicted } = evict(entries, cap);
	return { pairs: kept, evicted };
}

/**
 * Whether the undirected pair is in the list. Scans instead of binary-searching:
 * `data.json` syncs and is hand-editable, so the list may arrive unsorted, and a
 * linear scan is correct for any order and trivial at the 2 000-entry cap.
 */
export function isIgnored(pairs: readonly IgnoredPair[], a: string, b: string): boolean {
	const normalized = normalizePair(a, b);
	if (!normalized.ok) return false;
	const key = normalized.value;
	return pairs.some((entry) => entry.pair === key);
}

/**
 * Canonicalizes persisted data: `{ pair, addedAt }` objects and legacy bare strings
 * (addedAt 0), each pair re-normalized, malformed entries dropped, duplicates reduced
 * to the earliest stamp and the result sorted by pair. A hand-edited `data.json` can
 * never produce a non-canonical list.
 */
export function parsePairs(raw: unknown): IgnoredPair[] {
	if (!Array.isArray(raw)) return [];
	const byPair = new Map<string, number>();
	for (const entry of raw) {
		let key: string | null = null;
		let addedAt = 0;
		if (typeof entry === 'string') {
			key = canonicalKey(entry);
		} else if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
			const record = entry as { pair?: unknown; addedAt?: unknown };
			if (typeof record.pair !== 'string') continue;
			if (typeof record.addedAt !== 'number' || !Number.isFinite(record.addedAt)) continue;
			key = canonicalKey(record.pair);
			// A negative stamp is meaningless as an insertion time: treat it as legacy.
			addedAt = record.addedAt >= 0 ? record.addedAt : 0;
		}
		if (key === null) continue;
		const previous = byPair.get(key);
		// A legacy string carries 0, so it wins the dedupe and gets stamped by canonicalize.
		if (previous === undefined || addedAt < previous) byPair.set(key, addedAt);
	}
	return [...byPair.entries()]
		.map(([pair, addedAt]) => ({ pair, addedAt }))
		.sort((one, two) => compareCodeUnits(one.pair, two.pair));
}

/** parsePairs plus stamping, dedupe, sort and eviction - the one write-path canonicalizer. */
export function canonicalizeEntries(raw: unknown, cap: number, now: () => number): IgnoredPair[] {
	const stamped = parsePairs(raw).map((entry) =>
		// 0 is the legacy/fresh marker: a real insertion time is always stamped here.
		entry.addedAt === 0 ? { pair: entry.pair, addedAt: now() } : entry,
	);
	return evict(stamped, cap).kept;
}
