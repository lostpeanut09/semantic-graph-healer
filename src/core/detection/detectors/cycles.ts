/**
 * DET-05 Cycle (Ouroboros): a strongly connected component of two or more
 * notes, or a note linking to itself.
 *
 * The SCC traversal is iterative (see prepare.ts), so a 100k-note chain never
 * overflows the stack. The break-cycle suggestion is derived from sorted
 * note-only adjacency only, never from raw stored edge order, so it cannot
 * change with a different upsert order.
 */
import type { GraphView } from '../graphView';
import { compareCodeUnits, findingId } from '../id';
import { stronglyConnected } from '../prepare';
import type { DetectionContext, Detector, Finding } from '../types';

/** The first internal edge in code-unit order: source walk in member order, then sorted targets. */
function firstInternalEdge(
	members: readonly string[],
	graph: GraphView,
): { source: string; target: string } {
	const memberSet = new Set(members);
	for (const member of members) {
		const internal = graph
			.out(member)
			.filter((target) => memberSet.has(target))
			.sort(compareCodeUnits);
		const target = internal[0];
		if (target !== undefined) return { source: member, target };
	}
	// Unreachable for a real SCC, kept so the function is total without a throw.
	return { source: members[0] ?? '', target: members[1] ?? members[0] ?? '' };
}

/** One cycle finding over a sorted member list. */
function cycleFinding(
	members: readonly string[],
	graph: GraphView,
	confidence: number,
): Finding {
	return {
		id: findingId('cycle', members.join('\u0000'), members),
		kind: 'cycle',
		confidence,
		notes: members,
		explanation: `Cycle among ${members.length} notes: ${members.slice(0, 5).join(' → ')}${
			members.length > 5 ? ` and ${members.length - 5} more` : ''
		}.`,
		suggestion: { kind: 'break-cycle', payload: { remove: firstInternalEdge(members, graph) } },
	};
}

/** One self-loop finding: the repair removes the note's link to itself. */
function selfFinding(path: string, confidence: number): Finding {
	return {
		id: findingId('cycle', 'self', [path]),
		kind: 'cycle',
		confidence,
		notes: [path],
		explanation: `Self-link on ${path}.`,
		suggestion: { kind: 'break-cycle', payload: { remove: { source: path, target: path } } },
	};
}

/**
 * The cycle detector: vault scope reads the prepared SCCs, folder scope reruns
 * the same helper per folder over same-folder edges only. Self-loops are
 * always reported, in sorted note order, after the component findings.
 */
export const cycles: Detector = {
	id: 'cycle',
	detect(context: DetectionContext): Finding[] {
		const { graph, derived, constants, options, notes } = context;
		const confidence = constants.confidences.cycle;
		const findings: Finding[] = [];
		if (options.cycleScope === 'folder') {
			const groups = new Map<string, string[]>();
			for (const path of graph.sortedNotes) {
				const folder = notes.get(path)?.folder ?? '';
				const group = groups.get(folder);
				if (group) group.push(path);
				else groups.set(folder, [path]);
			}
			for (const folder of [...groups.keys()].sort(compareCodeUnits)) {
				const members = groups.get(folder)!;
				const memberSet = new Set(members);
				const sameFolderOut = (node: string): readonly string[] =>
					graph.out(node).filter((target) => memberSet.has(target));
				for (const component of stronglyConnected(members, sameFolderOut)) {
					findings.push(cycleFinding(component, graph, confidence));
				}
			}
		} else {
			for (const component of derived.stronglyConnected) {
				findings.push(cycleFinding(component, graph, confidence));
			}
		}
		for (const path of graph.sortedNotes) {
			if (graph.edgesFrom(path).some((edge) => edge.target === path)) {
				findings.push(selfFinding(path, confidence));
			}
		}
		return findings;
	},
};
