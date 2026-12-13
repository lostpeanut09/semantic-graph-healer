/**
 * Compact, sanitized note metadata detectors read beyond the edge index.
 *
 * Pure types only: the frontmatter sanitizer that produces these values lands
 * with the metadata adapter (05-07), so this module imports nothing.
 */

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
