import type { App, CachedMetadata, Reference } from 'obsidian';
import { parseLinktext, TFile } from 'obsidian';
import { err, ok, type Result } from '../model/errors';
import { classifyUnresolved, type TypedEdge } from '../model/graph';
import type { DirtySet, IMetadataSource } from '../ports/metadataSource';

interface EdgeCandidate {
	link: string;
	original: string;
	provenance: 'body' | 'frontmatter' | 'embed';
	provenanceKey?: string;
}

/** The only graph module allowed to touch Obsidian's API. */
export class NativeMetadataSource implements IMetadataSource {
	private readonly dirty = new Set<string>();

	constructor(private readonly app: App) {}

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
		return ok(this.toCandidates(cache).map((candidate) => this.resolveEdge(file, candidate)));
	}

	get dirtyPaths(): DirtySet {
		return this.dirty;
	}

	/** RED scaffold — event wiring lands in the GREEN step. */
	start(): void {}

	private toCandidates(cache: CachedMetadata): EdgeCandidate[] {
		const fromReferences = (references: Reference[] | undefined, provenance: EdgeCandidate['provenance']): EdgeCandidate[] =>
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
		const { path: linkpath } = parseLinktext(candidate.link);
		const dest = this.app.metadataCache.getFirstLinkpathDest(linkpath, file.path);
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
