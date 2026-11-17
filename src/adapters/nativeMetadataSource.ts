import type { App } from 'obsidian';
import { TFile } from 'obsidian';
import { err, ok, type Result } from '../model/errors';
import type { TypedEdge } from '../model/graph';
import type { DirtySet, IMetadataSource } from '../ports/metadataSource';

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
			return ok([]);
		}
		// RED scaffold: candidate build + link resolution land in the GREEN step.
		return ok([]);
	}

	get dirtyPaths(): DirtySet {
		return this.dirty;
	}
}
