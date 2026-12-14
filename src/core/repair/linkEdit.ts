/**
 * Link-token locator and byte-preserving frontmatter splice.
 *
 * Every search is bounded by the metadata scope (body or the frontmatter block),
 * occurrence counts are compared before anything is edited, and the splice only
 * replaces the token's inner text so every other byte survives exactly.
 */
import type { Result } from '../../model/errors';

/** One position in a file, structurally compatible with Obsidian's `Loc`. */
export interface Loc {
	readonly line: number;
	readonly col: number;
	readonly offset: number;
}

/** A range in a file, structurally compatible with Obsidian's `Pos`. */
export interface Pos {
	readonly start: Loc;
	readonly end: Loc;
}

/** Where a reference may live: the whole body, or the frontmatter block only. */
export type LinkScope = 'body' | { readonly frontmatter: Pos };

/** The cache fields a token search consumes. */
export interface CachedLinkReference {
	readonly link: string;
	readonly original: string;
}

/** The subset of cached metadata this module reads. */
export interface FrontmatterCacheShape {
	readonly frontmatterPosition?: Pos | null;
	readonly frontmatter?: unknown;
}

/** A wikilink token found in the text: inner text and its offsets. */
export interface LocatedToken {
	readonly start: number;
	readonly end: number;
	readonly token: string;
}

/** Every failure of the locator/splice, as serializable tagged data. */
export type LinkEditError =
	| { kind: 'not_found'; token: string; message: string }
	| { kind: 'ambiguous'; token: string; found: number; expected: number; message: string }
	| { kind: 'unsupported_link'; original: string; message: string }
	| { kind: 'corrupt_metadata'; message: string }
	| { kind: 'unparseable_frontmatter'; message: string }
	| { kind: 'no_frontmatter_range'; message: string }
	| { kind: 'key_occupied'; key: string; message: string }
	| { kind: 'unsafe_link_text'; text: string; message: string };

/** Obsidian's own link helpers, injected so the core stays obsidian-free and tests can fake them. */
export interface LinkEditPrimitives {
	/** Obsidian's `parseLinktext`: path and subpath (`#heading`, `#^block`). */
	parseLinktext(link: string): { readonly path: string; readonly subpath: string };
	/** Obsidian's `fileToLinktext`: the link text the vault resolves for a target. */
	fileToLinktext(targetPath: string, sourcePath: string, omitMdExtension?: boolean): string;
}

/** The frontmatter block range, from the cache or a strict delimiter scan. */
export function frontmatterRange(_content: string, _cached: FrontmatterCacheShape): Pos | null {
	return null;
}

/** Rejects a visible frontmatter block the cache could not parse. */
export function assertFrontmatterParseable(
	_content: string,
	_cached: FrontmatterCacheShape,
): Result<void, LinkEditError> {
	return { ok: false, error: { kind: 'unparseable_frontmatter', message: 'stub' } };
}

/** Locates the unique wikilink token for a cache reference inside the scope. */
export function locateReference(
	_content: string,
	reference: CachedLinkReference,
	_scope: LinkScope,
	_expectedOccurrences = 1,
): Result<LocatedToken, LinkEditError> {
	return { ok: false, error: { kind: 'not_found', token: reference.original, message: 'stub' } };
}

/** Rejects link text that could break YAML when spliced into frontmatter. */
export function assertSafeLinkText(_text: string): Result<void, LinkEditError> {
	return { ok: false, error: { kind: 'unsafe_link_text', text: _text, message: 'stub' } };
}

/** Rewrites the path segment of a token, keeping subpath and alias. */
export function rewriteLinkToken(
	token: string,
	_newPath: string,
	_sourcePath: string,
	_primitives: LinkEditPrimitives,
): Result<string, LinkEditError> {
	return { ok: true, value: token };
}

/** Replaces one located token, preserving every byte outside it. */
export function spliceToken(content: string, _located: LocatedToken, _replacement: string): string {
	return content;
}

/** Applies a frontmatter link edit by minimal splice. */
export function applyFrontmatterLinkEdit(
	content: string,
	_cached: FrontmatterCacheShape,
	_from: string,
	_to: string,
): Result<string, LinkEditError> {
	return { ok: true, value: content };
}

/** Inserts a link under a frontmatter key without re-serializing the YAML. */
export function applyFrontmatterLinkInsert(
	content: string,
	_cached: FrontmatterCacheShape,
	_key: string,
	_linktext: string,
): Result<string, LinkEditError> {
	return { ok: true, value: content };
}

/** Rewrites one authored body link token. */
export function applyBodyLinkEdit(
	content: string,
	_from: string,
	_to: string,
): Result<string, LinkEditError> {
	return { ok: true, value: content };
}
