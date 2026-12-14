/**
 * The permanent ignore list of note pairs: a bounded, normalized, undirected set
 * persisted in `data.json`.
 *
 * Keys are `a|b` over normalized vault-relative POSIX paths, sorted by code unit,
 * so ignoring (b, a) is the same entry as (a, b). Entries carry their insertion
 * time: the cap evicts the oldest entry, never the lexicographically first one.
 * Pure except `normalizePath`, so the settings schema and the control path share it.
 */
import type { Result } from '../../model/errors';

/** Hard cap on the persisted list: data.json syncs, so it must stay small (T-07-13). */
export const IGNORE_MAX_PAIRS = 2000;

/** One ignored pair: the canonical `a|b` key and when it was added. */
export interface IgnoredPair {
	readonly pair: string;
	readonly addedAt: number;
}

/** Why a pair cannot be ignored. */
export type IgnoreError = { kind: 'self_pair'; path: string } | { kind: 'empty_path' };

/** Canonical undirected key for two vault paths, or a typed rejection. */
export function normalizePair(_a: string, _b: string): Result<string, IgnoreError> {
	return { ok: true, value: '' };
}

/** Merges new pair keys into the list, stamping and evicting; reports evictions. */
export function mergePairs(
	_existing: readonly IgnoredPair[],
	_addedKeys: readonly string[],
	_cap: number,
	_now: () => number,
): { pairs: IgnoredPair[]; evicted: IgnoredPair[] } {
	return { pairs: [], evicted: [] };
}

/** Whether the undirected pair is in the (sorted) list; binary search, no full scan. */
export function isIgnored(_pairs: readonly IgnoredPair[], _a: string, _b: string): boolean {
	return false;
}

/** Canonicalizes persisted data: objects and legacy strings, malformed entries dropped. */
export function parsePairs(_raw: unknown): IgnoredPair[] {
	return [];
}

/** parsePairs plus stamping, dedupe, sort and eviction - the one write-path canonicalizer. */
export function canonicalizeEntries(_raw: unknown, _cap: number, _now: () => number): IgnoredPair[] {
	return [];
}
