/**
 * Compact, sanitized note metadata detectors read beyond the edge index.
 *
 * Pure types only: the frontmatter sanitizer that produces these values lands
 * with the metadata adapter (05-07), so this module imports nothing.
 */

// RED stubs: wrong-value bodies so the planned assertions fail instead of a load error.
// The GREEN commit replaces them with the real sanitizer and tag normalizer.

/** Caps for the sanitizer; mirrors DEFAULT_CONSTANTS.factLimits (src/core/detection/constants.ts). */
export const FACT_LIMITS = Object.freeze({ maxKeys: 0, maxValuesPerKey: 0, maxStringLength: 0 });

/** Turns untrusted frontmatter into a bounded, prototype-free record. */
export function sanitizeFrontmatter(_raw: unknown): FrontmatterFacts {
	return { multiValueKeys: [], scalars: Object.create(null) as Record<string, string> };
}

/** Strips '#', drops empties, dedupes and sorts tags. */
export function normalizeTags(raw: readonly string[]): string[] {
	return [...raw];
}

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
	readonly frontmatter: FrontmatterFacts;
	/** TFile.stat.mtime. */
	readonly mtime: number;
}
