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
	provenance: 'body' | 'frontmatter' | 'embed' | 'integration';
	provenanceKey?: string;
	resolved: boolean;
	unresolvedKind?: 'doc' | 'file' | 'external';
}

/** A note in the graph: its vault-relative POSIX path and display name. */
export interface Note {
	path: string;
	name: string;
}

/** A raw link occurrence: linking note, authored linktext and resolved target (null when unresolved). */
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

/**
 * REP-17: one edge per (source, target, kind), keeping the highest confidence and the existing
 * edge on a strict tie. Consumed by Phase 4/5 detectors; a per-edge rationale is deferred until
 * the first non-explicit producer exists.
 *
 * Integration edges additionally key on their direction label: an adapter can report the same
 * note pair under both `up` and `down`, and collapsing the pair would hide the contradiction
 * (and drop one direction) before any detector sees it.
 */
export function mergeEdges(incoming: readonly TypedEdge[], existing: readonly TypedEdge[]): TypedEdge[] {
	const byKey = new Map<string, TypedEdge>();
	for (const edge of existing) {
		byKey.set(edgeKey(edge), edge);
	}
	for (const edge of incoming) {
		const key = edgeKey(edge);
		const prev = byKey.get(key);
		// Strict greater-than: no epsilon, so equal confidences keep the first-seen edge.
		byKey.set(key, prev ? (edge.confidence > prev.confidence ? edge : prev) : edge);
	}
	return [...byKey.values()];
}

function edgeKey(edge: TypedEdge): string {
	const target = edge.target ?? `linktext:${edge.linktext}`;
	// Only a labeled integration edge gets its own identity: an unlabeled one
	// still merges with native evidence as before.
	const label =
		edge.provenance === 'integration' && edge.provenanceKey
			? `\u0000${edge.provenanceKey}`
			: '';
	return `${edge.source}\u0000${target}\u0000${edge.kind}${label}`;
}
