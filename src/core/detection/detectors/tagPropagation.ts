/**
 * REP-09 tag-propagation emitter: a parent note's tags that most of its
 * hierarchy children already carry are proposed for the children missing
 * them. This detector is a CANDIDATE generator only - it reads merged
 * NoteFacts tags (body hashtags included) and never settings; the repair
 * planner re-validates the tag against the parent's FRONTMATTER tags at plan
 * time, applies the coverage threshold and exclusions, and owns every write.
 */
import { compareCodeUnits, findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** Adds one directional parent -> child pair in the downward map. */
function addChild(map: Map<string, Set<string>>, parent: string, child: string): void {
	let set = map.get(parent);
	if (!set) {
		set = new Set();
		map.set(parent, set);
	}
	set.add(child);
}

/**
 * The downward hierarchy map in one pass over resolved hierarchy edges:
 * `up`/`parent` name the parent as the edge target (the source is the child),
 * `down`/`child` name it as the source. Branching keys (`next`/`prev`) and
 * body edges never create a parent-child pair.
 */
function childrenByParent(context: DetectionContext): ReadonlyMap<string, readonly string[]> {
	const levelKeys = new Set(context.constants.levelKeys);
	const map = new Map<string, Set<string>>();
	const { graph } = context;
	for (const source of graph.sortedNotes) {
		for (const edge of graph.edgesFrom(source)) {
			const target = edge.target;
			if (target === null || target === source || !graph.isNote(target)) continue;
			const key = edge.provenanceKey;
			if (key === undefined || !levelKeys.has(key)) continue;
			// Integration-derived evidence never authors content (mirrors T-12-16).
			if (edge.provenance === 'integration') continue;
			if (key === 'up' || key === 'parent') addChild(map, target, source);
			else addChild(map, source, target);
		}
	}
	const sorted = new Map<string, readonly string[]>();
	for (const [parent, children] of map) {
		sorted.set(parent, [...children].sort(compareCodeUnits));
	}
	return sorted;
}

/** Whether a child's merged tags already carry the tag (a nested child tag counts). */
function carriesTag(tags: readonly string[] | undefined, tag: string): boolean {
	if (tags === undefined) return false;
	const loweredTag = tag.toLowerCase();
	return tags.some((value) => {
		const lowered = value.toLowerCase();
		return lowered === loweredTag || lowered.startsWith(`${loweredTag}/`);
	});
}

/** The tag-propagation detector: one finding per (parent, missing tag) with at least 2 children. */
export const tagPropagation: Detector = {
	id: 'tag-propagation',
	detect(context: DetectionContext): Finding[] {
		const downward = childrenByParent(context);
		const findings: Finding[] = [];
		for (const parent of context.graph.sortedNotes) {
			const children = downward.get(parent);
			if (children === undefined || children.length < 2) continue;
			const parentTags = context.notes.get(parent)?.tags ?? [];
			for (const tag of [...parentTags].sort(compareCodeUnits)) {
				const missingChildren = children.filter(
					(child) => !carriesTag(context.notes.get(child)?.tags, tag),
				);
				if (missingChildren.length === 0) continue;
				const totalChildren = children.length;
				const covered = totalChildren - missingChildren.length;
				const confidence = covered / totalChildren;
				findings.push({
					id: findingId('tag-propagation', tag, [parent, ...missingChildren]),
					kind: 'tag-propagation',
					confidence,
					notes: [parent, ...missingChildren],
					explanation: `Tag ${tag} on ${parent} is carried by ${covered} of ${totalChildren} hierarchy children; ${missingChildren.length} missing.`,
					suggestion: {
						kind: 'propagate-tags',
						payload: { parent, tag, missingChildren, totalChildren },
					},
				});
			}
		}
		return findings;
	},
};
