/**
 * The post-write parse oracle over Obsidian's metadata cache: after a repair
 * write, wait for the cache to re-parse that file (its `changed` event, bounded
 * by a timeout), then judge the parse. The executor treats a positive parse
 * failure as corruption and rolls the batch back; a timeout is only logged,
 * because absence of evidence is not evidence of corruption (P0-06 safety net).
 */
import { frontmatterRange } from '../core/repair/linkEdit';
import { DEFAULT_REPAIR_CONSTANTS } from '../core/repair/constants';
import type { PostWriteOracle, PostWriteVerdict, RepairStep } from '../core/repair/repairPlan';

/** One cached reference, the subset the oracle reads. */
interface CachedReferenceLike {
	readonly link: string;
	readonly original: string;
}

/** The cached metadata fields the oracle reads; Obsidian's CachedMetadata satisfies it. */
export interface CachedMetadataLike {
	readonly frontmatter?: unknown;
	readonly links?: readonly CachedReferenceLike[];
	readonly embeds?: readonly CachedReferenceLike[];
	readonly frontmatterLinks?: readonly (CachedReferenceLike & { readonly key: string })[];
}

/**
 * The metadata cache as the oracle sees it, generic over the event-ref type so
 * Obsidian's own `MetadataCache` satisfies it structurally.
 */
export interface MetadataCacheLike<Ref = unknown> {
	getFileCache(path: string): CachedMetadataLike | null;
	on(name: 'changed', callback: (file: { readonly path: string }) => void): Ref;
	offref(ref: Ref): void;
}

/** Tunables: only the wait bound, injected so tests never sleep for seconds. */
export interface MetadataCacheOracleOptions {
	/** How long to wait for the cache to re-parse one file; a timeout is `unverified`. */
	readonly timeoutMs?: number;
}

/** The path part of an authored link text: brackets, alias and subpath removed. */
function pathOf(text: string): string {
	const trimmed = text.trim();
	const inner = trimmed.startsWith('[[') && trimmed.endsWith(']]') ? trimmed.slice(2, -2) : trimmed;
	const bar = inner.indexOf('|');
	const withoutAlias = bar === -1 ? inner : inner.slice(0, bar);
	const hash = withoutAlias.indexOf('#');
	const path = hash === -1 ? withoutAlias : withoutAlias.slice(0, hash);
	return path.endsWith('.md') ? path.slice(0, -'.md'.length) : path;
}

/**
 * The link a step leaves behind, or null for a removal. A value rewrite's `to` is
 * the winning candidate value, which may be a bracketed link text.
 */
function expectedToken(step: RepairStep): string | null {
	switch (step.kind) {
		case 'append-link':
			return step.linktext;
		case 'frontmatter-link-insert':
			return step.linktext;
		case 'frontmatter-link-edit':
			return step.to;
		case 'body-link-edit':
			return step.to;
		case 'frontmatter-value-rewrite':
			return step.to;
		case 'frontmatter-link-remove':
			return null;
		case 'body-link-remove':
			return null;
		case 'create-file':
			// No pre-existing token to look for: the cache only has to parse the
			// new file (verified via the frontmatter check in `verify`).
			return null;
		case 'frontmatter-tag-insert':
			// A tag leaves no link reference: the cache only has to parse the
			// rewritten frontmatter (verified via the frontmatter check).
			return null;
	}
}

/** Whether one cached reference names the expected link. */
function referenceMatches(reference: CachedReferenceLike, expected: string): boolean {
	const wanted = pathOf(expected);
	return pathOf(reference.link) === wanted || pathOf(reference.original) === wanted;
}

/**
 * Waits for the cache's `changed` event for one path, or the timeout. Resolves
 * true on the event, false on the timeout; never rejects.
 */
export class MetadataCacheOracle<Ref> implements PostWriteOracle {
	private readonly timeoutMs: number;

	constructor(
		private readonly cache: MetadataCacheLike<Ref>,
		options: MetadataCacheOracleOptions = {},
	) {
		this.timeoutMs = options.timeoutMs ?? DEFAULT_REPAIR_CONSTANTS.oracle.timeoutMs;
	}

	async verify(path: string, content: string, step: RepairStep): Promise<PostWriteVerdict> {
		const expected = expectedToken(step);
		// A cache that already shows the intended result needs no wait. A stale cache
		// can only make this optimistic, never a false rollback.
		if (this.satisfies(path, content, expected)) return 'ok';
		const changed = await this.waitForChange(path);
		if (!changed) return 'unverified';
		const cache = this.cache.getFileCache(path);
		if (cache === null) return 'unverified';
		// A visibly present frontmatter block the cache did not parse is exactly the
		// corruption this oracle exists to catch.
		if (frontmatterRange(content, {}) !== null && cache.frontmatter == null) {
			return 'parse-failure';
		}
		if (expected === null) return 'ok';
		return this.references(cache).some((reference) => referenceMatches(reference, expected))
			? 'ok'
			: 'unverified';
	}

	/** The cache's current view: parses, and (when a link is expected) shows it. */
	private satisfies(path: string, content: string, expected: string | null): boolean {
		const cache = this.cache.getFileCache(path);
		if (cache === null) return false;
		if (frontmatterRange(content, {}) !== null && cache.frontmatter == null) return false;
		if (expected === null) return true;
		return this.references(cache).some((reference) => referenceMatches(reference, expected));
	}

	private references(cache: CachedMetadataLike): CachedReferenceLike[] {
		return [...(cache.frontmatterLinks ?? []), ...(cache.links ?? []), ...(cache.embeds ?? [])];
	}

	private waitForChange(path: string): Promise<boolean> {
		return new Promise((resolve) => {
			let settled = false;
			let ref: Ref | undefined;
			const finish = (changed: boolean): void => {
				if (settled) return;
				settled = true;
				window.clearTimeout(timer);
				if (ref !== undefined) this.cache.offref(ref);
				resolve(changed);
			};
			const timer = window.setTimeout(() => finish(false), this.timeoutMs);
			ref = this.cache.on('changed', (file) => {
				if (file.path === path) finish(true);
			});
			// The event may have fired before this subscription: a registration that
			// already carries the event is impossible to distinguish, so the wait is
			// the price; a timeout is only `unverified`.
		});
	}
}
