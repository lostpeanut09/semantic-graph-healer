/**
 * RED stub for the community partition (05-11 Task 1): the real modularity
 * local moving replaces these bodies in the GREEN commit.
 */
import type { GraphView } from './graphView';

/** RED stub: returns no partition at all. */
export function detectCommunities(_graph: GraphView): Map<string, number> {
	return new Map();
}

/** RED stub: returns no canonical labels at all. */
export function canonicalizeLabels(_labels: ReadonlyMap<string, string>): Map<string, number> {
	return new Map();
}
