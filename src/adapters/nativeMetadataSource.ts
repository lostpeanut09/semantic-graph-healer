import type { App, EventRef, TAbstractFile } from 'obsidian';
import { TFile } from 'obsidian';
import * as z from 'zod/mini';
import { err, ok, type Result } from '../model/errors';
import { classifyUnresolved, type TypedEdge } from '../model/graph';
import { normalizeHeadings, normalizeTags, sanitizeFrontmatter, type NoteFacts } from '../model/noteFacts';
import { cachedMetadataShapeSchema, edgeCandidateSchema } from '../model/schemas';
import type { DirtySet, IMetadataSource } from '../ports/metadataSource';
import { linktextPath, resolveLinkpath } from './linkPaths';

type EdgeCandidate = z.infer<typeof edgeCandidateSchema>;

/**
 * Frontmatter tags the way `getAllTags` reads them: a comma/space separated string
 * or a list of strings. The test mock provides no `getAllTags`, so the adapter
 * collects the same inputs itself.
 */
const tagsFromFrontmatter = (frontmatter: unknown): string[] => {
	if (typeof frontmatter !== 'object' || frontmatter === null) return [];
	const tags = (frontmatter as Record<string, unknown>)['tags'];
	if (typeof tags === 'string') return tags.split(/[,\s]+/);
	if (Array.isArray(tags)) return tags.filter((tag): tag is string => typeof tag === 'string');
	return [];
};

/** The only graph module allowed to touch Obsidian's API. */
export class NativeMetadataSource implements IMetadataSource {
	private readonly dirty = new Set<string>();
	private readonly pendingResolve = new Set<string>();
	private cachesReady = false;
	private resolutionComplete = false;

	constructor(
		private readonly app: App,
		private readonly register: (ref: EventRef) => void = () => undefined,
	) {}

	edgesForPath(path: string): Result<TypedEdge[]> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			return err({ kind: 'not_found', path });
		}
		const cache = this.app.metadataCache.getFileCache(file);
		if (cache === null) {
			// An unindexed file is not an error.
			return ok([]);
		}
		// D-03/D-04b: a bad MetadataCache shape is a vault-side failure converted to Result::Err
		// at the port. Validate the RAW cache before mapping, so a non-array link list or a null
		// element cannot throw a TypeError out of `.map()`. No try/catch: programming errors
		// still propagate as throws.
		const shape = cachedMetadataShapeSchema.safeParse(cache);
		if (!shape.success) {
			return err({ kind: 'parse', path, issues: shape.error.issues.map((issue) => issue.message) });
		}
		const parsed = z.array(edgeCandidateSchema).safeParse(this.toCandidates(shape.data));
		if (!parsed.success) {
			return err({ kind: 'parse', path, issues: parsed.error.issues.map((issue) => issue.message) });
		}
		return ok(parsed.data.map((candidate) => this.resolveEdge(file, candidate)));
	}

	/**
	 * Sanitized metadata beyond the edge index. A missing file is a typed error; an
	 * unindexed file is not — its cache-less facts still carry name, folder and mtime.
	 */
	factsForPath(path: string): Result<NoteFacts> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			return err({ kind: 'not_found', path });
		}
		const cache = this.app.metadataCache.getFileCache(file);
		// The vault root folder's path is '/', but NoteFacts documents '' at the root:
		// levelOf counts path segments, so '/' would count as two levels (WR-02).
		const parentPath = file.parent?.path ?? '';
		let tags: string[] = [];
		let headings: string[] = [];
		if (cache !== null) {
			// The same boundary validation edgesForPath does: a malformed cache shape is a
			// vault-side failure converted to Result::Err, never a TypeError (IN-06).
			const shape = cachedMetadataShapeSchema.safeParse(cache);
			if (!shape.success) {
				return err({ kind: 'parse', path, issues: shape.error.issues.map((issue) => issue.message) });
			}
			tags = this.allTagsFor(shape.data.tags, cache.frontmatter);
			// Headings ride the same single validated cache read - no new I/O.
			headings = normalizeHeadings(shape.data.headings ?? []);
		}
		return ok({
			path: file.path,
			name: file.basename,
			folder: parentPath === '/' ? '' : parentPath,
			tags: normalizeTags(tags),
			headings,
			// cache.frontmatter is untyped user YAML: it only ever leaves through the sanitizer.
			frontmatter: sanitizeFrontmatter(cache === null ? undefined : cache.frontmatter),
			mtime: file.stat.mtime,
		});
	}

	/** Inline tags plus frontmatter tags, mirroring `getAllTags` (the mock has no such export). */
	private allTagsFor(
		tags: readonly { tag: string }[] | undefined,
		frontmatter: unknown,
	): string[] {
		return [...(tags ?? []).map((tag) => tag.tag), ...tagsFromFrontmatter(frontmatter)];
	}

	get dirtyPaths(): DirtySet {
		return this.dirty;
	}

	/** Consumes the dirty set so an index pass cannot re-read the same paths forever (Pitfall 9). */
	drainDirtyPaths(): string[] {
		const paths = [...this.dirty];
		this.dirty.clear();
		return paths;
	}

	/** Register inside onLayoutReady: a vault `create` fires for every file on vault load otherwise. */
	start(): void {
		this.app.workspace.onLayoutReady(() => this.registerEvents());
	}

	private registerEvents(): void {
		const vault = this.app.vault;
		const cache = this.app.metadataCache;

		this.register(vault.on('create', (file: TAbstractFile) => {
			if (file instanceof TFile) this.noteChanged(file.path);
		}));
		this.register(vault.on('modify', (file: TAbstractFile) => {
			if (file instanceof TFile) this.noteChanged(file.path);
		}));
		this.register(vault.on('delete', (file: TAbstractFile) => {
			if (file instanceof TFile) this.dirty.add(file.path);
		}));
		// D-06: metadataCache `changed` does not fire on rename — remove and insert in one cycle.
		this.register(vault.on('rename', (file: TAbstractFile, oldPath: string) => {
			if (file instanceof TFile) {
				this.dirty.delete(oldPath);
				this.noteChanged(file.path);
			}
		}));
		this.register(cache.on('changed', (file: TFile) => this.noteChanged(file.path)));
		// D-06: a rename requeues resolution, so this is where inbound-link self-heal is observed.
		this.register(cache.on('resolve', (file: TFile) => {
			this.dirty.add(file.path);
		}));
		this.register(cache.on('resolved', () => this.onResolved()));
		this.register(cache.on('deleted', (file: TFile) => {
			this.dirty.delete(file.path);
		}));
	}

	/** A path whose links may still be dangling when first read. */
	private noteChanged(path: string): void {
		this.dirty.add(path);
		this.pendingResolve.add(path);
	}

	/**
	 * Batch-completion barrier plus D-05's two-phase startup readiness: the first `resolved`
	 * means caches are valid, subsequent ones mean link resolution is complete. Both jobs share
	 * this one handler, so every re-read stays ordered on the main thread.
	 */
	private onResolved(): void {
		if (!this.cachesReady) {
			this.cachesReady = true;
		} else if (!this.resolutionComplete) {
			this.resolutionComplete = true;
		}
		for (const path of this.pendingResolve) {
			this.dirty.add(path);
		}
		this.pendingResolve.clear();
	}

	private toCandidates(cache: z.infer<typeof cachedMetadataShapeSchema>): EdgeCandidate[] {
		const fromReferences = (
			references: { link: string; original: string }[] | undefined,
			provenance: EdgeCandidate['provenance'],
		): EdgeCandidate[] =>
			(references ?? []).map((reference) => ({
				link: reference.link,
				original: reference.original,
				provenance,
			}));
		return [
			...fromReferences(cache.links, 'body'),
			...fromReferences(cache.embeds, 'embed'),
			...(cache.frontmatterLinks ?? []).map((reference) => ({
				link: reference.link,
				original: reference.original,
				provenance: 'frontmatter' as const,
				provenanceKey: reference.key,
			})),
		];
	}

	private resolveEdge(file: TFile, candidate: EdgeCandidate): TypedEdge {
		const linkpath = linktextPath(candidate.link);
		const dest = resolveLinkpath(this.app.metadataCache, linkpath, file.path);
		const target = dest ? dest.path : null;
		return {
			source: file.path,
			target,
			kind: 'explicit',
			confidence: 1.0,
			linktext: candidate.original,
			provenance: candidate.provenance,
			provenanceKey: candidate.provenanceKey,
			resolved: dest !== null,
			unresolvedKind: dest ? undefined : classifyUnresolved(candidate.link),
		};
	}
}
