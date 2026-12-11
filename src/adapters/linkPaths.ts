import type { MetadataCache, TFile } from 'obsidian';
import { parseLinktext } from 'obsidian';

/**
 * D-07: the only place a path-resolution primitive is named. All resolution goes through
 * Obsidian's own helpers with vault-relative POSIX paths from `TFile.path`; unresolved linktexts
 * are untrusted input and are never decoded or concatenated into a path by hand.
 */

export function linktextPath(link: string): string {
	return parseLinktext(link).path;
}

/**
 * Resolves a linktext path to a vault file through Obsidian's own resolution.
 * @returns the resolved file, or null when the linktext matches nothing
 */
export function resolveLinkpath(
	metadataCache: MetadataCache,
	linkpath: string,
	sourcePath: string,
): TFile | null {
	return metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
}
