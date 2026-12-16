/**
 * Content-aware embedding text (AIS-04): a body excerpt is read only for a
 * note a caller explicitly puts under review, behind a size gate, bounded to
 * {@link EXCERPT_MAX_CHARS} characters, secret-redacted, and content-hashed.
 * The reader is injected (production binds `vault.cachedRead` plus the stat
 * size in main.ts), so this module stays Obsidian-free and a whole-vault read
 * is impossible by construction - {@link excerptFor} only ever touches the
 * one path it is handed.
 */
import { contentDigestHex } from '../model/hash';
import { redactSecretAssignments, type NoteFacts } from '../model/noteFacts';

/** Maximum excerpt characters ever sent toward a provider or a cache key. */
export const EXCERPT_MAX_CHARS = 2000;

/** Files larger than this (stat size) are skipped without any body read. */
export const EXCERPT_MAX_BYTES = 1024 * 1024;

/** The injected vault surface: a stat-size probe and a scoped body read. */
export interface ExcerptReader {
	/** Byte size of `path`, or null when no such file exists. */
	sizeOf(path: string): number | null;
	/** The full body of exactly `path` (the caller bounds it afterwards). */
	read(path: string): Promise<string>;
}

/** The typed outcome of one scoped excerpt attempt; never a throw. */
export type ExcerptResult =
	| { kind: 'ok'; path: string; text: string; contentHash: string }
	| { kind: 'skipped-oversized'; path: string }
	| { kind: 'unavailable'; path: string; reason: string };

/** Content hash of one text: the same 128-bit digest the embedding cache keys on. */
export function contentHashFor(text: string): string {
	return contentDigestHex(text);
}

function redactBounded(raw: string): string {
	return redactSecretAssignments(raw).slice(0, EXCERPT_MAX_CHARS);
}

/**
 * Reads the excerpt for exactly `path`: an oversized file is skipped before
 * any body read (the `nativeCanvasSource` size-gate discipline), a missing
 * file or a failing reader is a typed `unavailable`, and a successful read
 * is redacted, bounded and hashed.
 */
export async function excerptFor(reader: ExcerptReader, path: string): Promise<ExcerptResult> {
	let size: number | null;
	try {
		size = reader.sizeOf(path);
	} catch {
		return { kind: 'unavailable', path, reason: 'size unavailable' };
	}
	if (size === null) return { kind: 'unavailable', path, reason: 'not found' };
	if (size > EXCERPT_MAX_BYTES) return { kind: 'skipped-oversized', path };
	let raw: string;
	try {
		raw = await reader.read(path);
	} catch {
		return { kind: 'unavailable', path, reason: 'read failed' };
	}
	const text = redactBounded(raw);
	return { kind: 'ok', path, text, contentHash: contentHashFor(text) };
}

/** One built embedding text plus its content hash (the cache-key input). */
export interface EmbeddingText {
	readonly text: string;
	readonly contentHash: string;
}

/**
 * The embedding text for one note: heading names joined with the (redacted,
 * bounded) excerpt, deterministically. An empty or unavailable excerpt
 * degrades to headings-only text; with neither headings nor excerpt the
 * note name from facts is the fallback, and with no facts at all the text
 * is empty.
 */
export function buildEmbeddingText(facts: NoteFacts | undefined, excerpt: string): EmbeddingText {
	const excerptText = excerpt.trim() === '' ? '' : redactBounded(excerpt);
	const parts = [...(facts?.headings ?? []), ...(excerptText === '' ? [] : [excerptText])];
	const text = parts.length > 0 ? parts.join('\n') : (facts?.name ?? '');
	return { text, contentHash: contentHashFor(text) };
}

/**
 * The context text a tribunal prompt carries for one note (replacing the
 * explanation-only text at the service layer): name, headings and the
 * bounded excerpt, each on its own line. Empty when nothing is known.
 */
export function buildContextText(facts: NoteFacts | undefined, excerpt: string): string {
	const excerptText = excerpt.trim() === '' ? '' : redactBounded(excerpt);
	const parts = [
		...(facts === undefined ? [] : [facts.name]),
		...(facts?.headings ?? []),
		...(excerptText === '' ? [] : [excerptText]),
	];
	return parts.join('\n');
}
