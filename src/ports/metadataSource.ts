import type { Result } from '../model/errors';
import type { TypedEdge } from '../model/graph';
import type { NoteFacts } from '../model/noteFacts';

/** Vault-relative POSIX paths that need re-reading. */
export type DirtySet = ReadonlySet<string>;

/**
 * Metadata port. Takes a `path: string`, never a `TFile`, so a fake — or Phase 12's
 * `DatacoreSource` — can implement the contract without importing `obsidian`.
 */
export interface IMetadataSource {
	edgesForPath(path: string): Result<TypedEdge[]>;
	/** Sanitized metadata for one note: tags, folder, name, mtime and frontmatter summary. */
	factsForPath(path: string): Result<NoteFacts>;
	readonly dirtyPaths: DirtySet;
	/** Consumes the dirty set: returns the pending paths and clears them (04-RESEARCH Pitfall 9). */
	drainDirtyPaths(): string[];
}
