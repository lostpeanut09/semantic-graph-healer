/**
 * DET-04 Missing reciprocal: a hierarchy-keyed frontmatter edge A→B with no
 * reverse edge B→A of any kind.
 *
 * Only keys in the constants hierarchy allowlist are structural (T-05-07): an
 * arbitrary frontmatter key can never impersonate `up` unless it literally is
 * `up`. The reverse check is a per-note Set built once and cached, so a hub
 * note is never rescanned per inbound edge.
 */
import type { GraphView } from '../graphView';
import { compareCodeUnits, findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** One pending finding plus the tuple keys it must be sorted by. */
interface ReciprocalFinding {
	readonly source: string;
	readonly target: string;
	readonly key: string;
	readonly finding: Finding;
}

/**
 * Lazy out-target Set per note: the first reverse check for a target builds its
 * Set from the sorted adjacency, every later check is a hash lookup.
 */
function outTargetCache(graph: GraphView): (path: string) => ReadonlySet<string> {
	const cache = new Map<string, ReadonlySet<string>>();
	return (path) => {
		let targets = cache.get(path);
		if (!targets) {
			targets = new Set(graph.out(path));
			cache.set(path, targets);
		}
		return targets;
	};
}

/** The reciprocal detector: one finding per one-way hierarchy link. */
export const missingReciprocals: Detector = {
	id: 'missing-reciprocal',
	detect(context: DetectionContext): Finding[] {
		const { graph, constants } = context;
		const hierarchyKeys = new Set(constants.hierarchyKeys);
		const outTargets = outTargetCache(graph);
		const seen = new Set<string>();
		const pending: ReciprocalFinding[] = [];
		for (const source of graph.sortedNotes) {
			for (const edge of graph.edgesFrom(source)) {
				const target = edge.target;
				const key = edge.provenanceKey;
				if (target === null || target === source || !graph.isNote(target)) continue;
				// Integration-derived evidence never authors content: a Breadcrumbs
				// inferred edge must not produce a frontmatter write (mirrors T-12-16).
				if (edge.provenance === 'integration') continue;
				if (key === undefined || !hierarchyKeys.has(key)) continue;
				const dedupe = `${source}\u0000${target}\u0000${key}`;
				if (seen.has(dedupe)) continue;
				seen.add(dedupe);
				if (outTargets(target).has(source)) continue;
				pending.push({
					source,
					target,
					key,
					finding: {
						id: findingId('missing-reciprocal', key, [source, target]),
						kind: 'missing-reciprocal',
						confidence: constants.confidences['missing-reciprocal'],
						notes: [source, target],
						explanation: `Frontmatter ${key} link from ${source} to ${target} has no reverse link.`,
						suggestion: {
							kind: 'add-reciprocal',
							payload: { from: target, to: source, key: constants.inverseHierarchyKey[key] },
						},
					},
				});
			}
		}
		pending.sort(
			(a, b) =>
				compareCodeUnits(a.source, b.source) ||
				compareCodeUnits(a.target, b.target) ||
				compareCodeUnits(a.key, b.key),
		);
		return pending.map((entry) => entry.finding);
	},
};
