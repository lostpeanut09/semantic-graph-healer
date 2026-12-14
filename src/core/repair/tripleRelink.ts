/**
 * Triple Relink: turns one `triple-relink` suggestion into a sequential,
 * pre-state-verified three-file repair plan.
 */
import type { Result } from '../../model/errors';
import type { Suggestion } from '../detection/types';
import type { CachedLinkReference, LinkEditPrimitives, Pos } from './linkEdit';
import type { RepairError, RepairPlan, RepairVault } from './repairPlan';

/** Vault path resolution, backed by Obsidian's own primitives in production. */
export interface LinkResolver {
	parseLinktext(link: string): { readonly path: string; readonly subpath: string };
	linktextPath(link: string): string;
	resolveLinkpath(linkpath: string, sourcePath: string): string | null;
	fileToLinktext(targetPath: string, sourcePath: string): string;
}

/** The cached metadata fields this planner consumes. */
export interface CachedNoteMetadata {
	readonly frontmatterPosition?: Pos | null;
	readonly frontmatter?: unknown;
	readonly links?: readonly CachedLinkReference[];
	readonly embeds?: readonly CachedLinkReference[];
	readonly frontmatterLinks?: readonly (CachedLinkReference & { readonly key: string })[];
}

/** The metadata cache as the planner sees it. */
export interface MetadataOracle {
	getFileCache(path: string): CachedNoteMetadata | null;
}

/** Everything a triple-relink plan needs; all collaborators injected. */
export interface TripleRelinkDeps {
	readonly vault: RepairVault;
	readonly links: LinkResolver;
	readonly metadata: MetadataOracle;
	readonly primitives?: LinkEditPrimitives;
	readonly ids?: { readonly id?: string; readonly batchId?: string };
	/** Explicit destructive choice: replace the direct A->C body link instead of add-only. */
	readonly removeDirect?: boolean;
}

/** Builds the plan for one triple-relink suggestion, or a typed rejection. */
export async function planTripleRelink(
	_suggestion: Suggestion,
	_deps: TripleRelinkDeps,
): Promise<Result<RepairPlan, RepairError>> {
	return {
		ok: false,
		error: { kind: 'unknown_suggestion', suggestionKind: 'triple-relink', message: 'stub' },
	};
}
