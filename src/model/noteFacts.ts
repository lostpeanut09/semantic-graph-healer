/**
 * Compact, sanitized note metadata detectors read beyond the edge index.
 *
 * Frontmatter is arbitrary user YAML, so {@link sanitizeFrontmatter} is a security
 * boundary, not a formatting helper: it yields a bounded, prototype-free,
 * secret-redacted record that is safe to clone across the worker boundary.
 */
import { compareCodeUnits } from './hash';

/** Allow-listed frontmatter summary: multi-value keys plus scalar values. */
export interface FrontmatterFacts {
	readonly multiValueKeys: readonly { key: string; values: readonly string[] }[];
	readonly scalars: Readonly<Record<string, string>>;
}

/** What one note contributes to detection besides its edges. */
export interface NoteFacts {
	/** Vault-relative POSIX path. */
	readonly path: string;
	/** Basename without extension. */
	readonly name: string;
	/** Parent folder path; '' at the vault root. */
	readonly folder: string;
	/** Tags with '#' stripped, deduped and sorted. */
	readonly tags: readonly string[];
	/** Heading names only (no levels), in document order, bounded and redacted. */
	readonly headings: readonly string[];
	readonly frontmatter: FrontmatterFacts;
	/** TFile.stat.mtime. */
	readonly mtime: number;
}

/**
 * Caps enforced by {@link sanitizeFrontmatter} and {@link normalizeTags}. Mirrors
 * `DEFAULT_CONSTANTS.factLimits` (`src/core/detection/constants.ts` owns the canonical
 * values); a test asserts the two are deep-equal so they cannot drift.
 */
export const FACT_LIMITS = Object.freeze({
	maxKeys: 100,
	maxValuesPerKey: 20,
	maxStringLength: 200,
	maxTags: 100,
	maxHeadings: 50,
});

/** Keys that would tamper with an object's prototype if they were ever assigned. */
const DANGEROUS_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Fixed linear pattern (no nested quantifiers) tested against truncated keys only (Pitfall 8). */
const SECRET_KEY_PATTERN = /api[-_]?key|token|secret|password/i;

/**
 * Whether a frontmatter key names a secret. The one policy shared by the
 * sanitizer and by detectors that re-check sanitized keys, so the two cannot
 * drift (WR-07).
 */
export function isSecretShapedKey(key: string): boolean {
	return SECRET_KEY_PATTERN.test(key);
}

const isPrimitive = (value: unknown): value is string | number | boolean =>
	typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

/**
 * Turns untrusted frontmatter into at most {@link FACT_LIMITS.maxKeys} allow-listed
 * entries: primitive scalars become strings, primitive arrays become multi-value
 * entries, and everything else (nested objects, arrays of objects, null) is dropped.
 * Keys are truncated to {@link FACT_LIMITS.maxStringLength}; keys matching the
 * secret pattern have both their scalar and their list values replaced by
 * `[redacted]` so no raw value ever crosses the worker boundary.
 * Dangerous keys are skipped before they are read; the scalar record has no prototype.
 */
export function sanitizeFrontmatter(raw: unknown): FrontmatterFacts {
	const scalars = Object.create(null) as Record<string, string>;
	const multiValueKeys: { key: string; values: string[] }[] = [];
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		return { scalars, multiValueKeys };
	}
	const record = raw as Record<string, unknown>;
	let kept = 0;
	const seen = new Set<string>();
	for (const rawKey of Object.keys(record).sort(compareCodeUnits)) {
		if (kept >= FACT_LIMITS.maxKeys) break;
		// Checked before the read: a dangerous key is never even looked up.
		if (DANGEROUS_KEYS.has(rawKey) || rawKey === 'position') continue;
		// The key crosses the worker boundary too: bound it first, then dedupe on the
		// bounded form so two long keys sharing a prefix cannot produce duplicate entries.
		const key = rawKey.slice(0, FACT_LIMITS.maxStringLength);
		if (seen.has(key)) continue;
		// Tested on the bounded key only: the pattern is linear but must stay O(200).
		const secretShaped = isSecretShapedKey(key);
		const value = record[rawKey];
		if (Array.isArray(value)) {
			const values = secretShaped
				? ['[redacted]']
				: value
						.slice(0, FACT_LIMITS.maxValuesPerKey)
						.filter(isPrimitive)
						.map((item) => String(item).slice(0, FACT_LIMITS.maxStringLength));
			if (values.length > 0) {
				seen.add(key);
				multiValueKeys.push({ key, values });
				kept += 1;
			}
		} else if (isPrimitive(value)) {
			seen.add(key);
			scalars[key] = secretShaped ? '[redacted]' : String(value).slice(0, FACT_LIMITS.maxStringLength);
			kept += 1;
		}
	}
	return { scalars, multiValueKeys };
}

const SECRET_ASSIGNMENT_PATTERN = /(api[-_]?key|token|secret|password)(\s*[:=]\s*)\S+/gi;

/**
 * Secret-assignment redaction for free text crossing toward a provider: an
 * `api-key`/`token`/`secret`/`password` assignment value (after `:` or `=`)
 * becomes `[redacted]`, in the same key-pattern family as
 * {@link sanitizeFrontmatter}. Ordinary prose mentioning those words without
 * an assignment is untouched.
 */
export function redactSecretAssignments(text: string): string {
	return text.replace(SECRET_ASSIGNMENT_PATTERN, '$1$2[redacted]');
}

/** One raw headings-cache entry; Obsidian spells the text field `heading`. */
export interface HeadingEntryLike {
	readonly heading: string;
	readonly level: number;
}

/**
 * Heading names only, in document order: malformed entries (non-string name,
 * negative or non-finite level, non-object) drop per-entry without touching
 * siblings, names are secret-redacted, trimmed, truncated to
 * {@link FACT_LIMITS.maxStringLength}, deduped in first-seen order and capped
 * at {@link FACT_LIMITS.maxHeadings} - the same trust discipline as tags.
 */
export function normalizeHeadings(raw: readonly HeadingEntryLike[]): string[] {
	const headings: string[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (headings.length >= FACT_LIMITS.maxHeadings) break;
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
		const heading = (entry as { heading?: unknown }).heading;
		const level = (entry as { level?: unknown }).level;
		if (typeof heading !== 'string') continue;
		if (typeof level !== 'number' || !Number.isFinite(level) || level < 0) continue;
		const name = redactSecretAssignments(heading).trim().slice(0, FACT_LIMITS.maxStringLength);
		if (name.length === 0 || seen.has(name)) continue;
		seen.add(name);
		headings.push(name);
	}
	return headings;
}

/**
 * Normalizes raw tags: strips leading '#', drops empties, dedupes
 * case-sensitively, sorts by code unit and enforces the tag caps, so a
 * pathological tag list never crosses the worker boundary unbounded (IN-07).
 */
export function normalizeTags(raw: readonly string[]): string[] {
	const tags = new Set<string>();
	for (const tag of raw) {
		const stripped = tag.trim().replace(/^#+/, '').slice(0, FACT_LIMITS.maxStringLength);
		if (stripped.length > 0) tags.add(stripped);
	}
	return [...tags].sort(compareCodeUnits).slice(0, FACT_LIMITS.maxTags);
}
