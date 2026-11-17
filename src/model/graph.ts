/**
 * Pure typed graph model — intentionally imports nothing from `obsidian`.
 * Phase 4's worker bundle and Phase 5's detectors import this layer directly.
 */

export type EdgeKind = 'explicit' | 'semantic' | 'inferred' | 'ai_generated';

/** D-01: `target` is null exactly when the linktext resolved to nothing. */
export interface TypedEdge {
	source: string;
	target: string | null;
	kind: EdgeKind;
	confidence: number;
	linktext: string;
	provenance: 'body' | 'frontmatter' | 'embed';
	provenanceKey?: string;
	resolved: boolean;
	unresolvedKind?: 'doc' | 'file' | 'external';
}

export interface Note {
	path: string;
	name: string;
}

export interface Link {
	source: string;
	linktext: string;
	target: string | null;
}

/**
 * D-01: classify an unresolved linktext without normalising or rewriting it.
 * The linktext is user-authored, untrusted input (T-03-03) — classification reads it only.
 */
export function classifyUnresolved(link: string): 'doc' | 'file' | 'external' {
	if (/^[a-z][a-z0-9+.-]*:\/\//.test(link)) {
		return 'external';
	}
	const hash = link.indexOf('#');
	const path = hash === -1 ? link : link.slice(0, hash);
	if (/\.[^./\\]+$/.test(path)) {
		return 'file';
	}
	return 'doc';
}

/** RED scaffold — the REP-17 merge invariant lands in the GREEN step. */
export function mergeEdges(_incoming: readonly TypedEdge[], _existing: readonly TypedEdge[]): TypedEdge[] {
	return [];
}
