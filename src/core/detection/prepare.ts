/**
 * Shared derived indexes, computed once per detection pass so several detectors
 * do not each walk the graph.
 *
 * Every traversal here is iterative with an explicit stack: a 100k-note chain
 * must never reach the JS call-stack limit (05-RESEARCH Pitfall 3, T-05-08).
 */
import type { GraphView } from './graphView';
import { compareCodeUnits } from './id';

/** Indexes several detectors share, computed in one pass over the view. */
export interface DerivedIndexes {
	readonly sortedNotes: readonly string[];
	readonly outDegree: ReadonlyMap<string, number>;
	readonly inDegree: ReadonlyMap<string, number>;
	/** Strongly connected components with at least two notes, each sorted, ordered by first member. */
	readonly stronglyConnected: readonly (readonly string[])[];
	/** Undirected connected components, members sorted, largest component first. */
	readonly components: readonly (readonly string[])[];
	/** Articulation point -> size of the largest component its removal separates. */
	readonly articulation: ReadonlyMap<string, number>;
}

/**
 * Iterative Tarjan SCC: every component with at least two notes, each sorted by
 * code unit, the result ordered by first member.
 *
 * Self-loops are not components here: `GraphView` filters them out of adjacency
 * and the cycle detector reports them from the raw edges instead.
 */
export function stronglyConnected(
	nodes: readonly string[],
	out: (node: string) => readonly string[],
): string[][] {
	const index = new Map<string, number>();
	const low = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const result: string[][] = [];
	let counter = 0;
	for (const start of nodes) {
		if (index.has(start)) continue;
		const work: { node: string; neighbors: readonly string[]; i: number }[] = [
			{ node: start, neighbors: out(start), i: 0 },
		];
		index.set(start, counter);
		low.set(start, counter);
		counter++;
		stack.push(start);
		onStack.add(start);
		while (work.length > 0) {
			const frame = work[work.length - 1]!;
			if (frame.i < frame.neighbors.length) {
				const next = frame.neighbors[frame.i++]!;
				if (!index.has(next)) {
					index.set(next, counter);
					low.set(next, counter);
					counter++;
					stack.push(next);
					onStack.add(next);
					work.push({ node: next, neighbors: out(next), i: 0 });
				} else if (onStack.has(next)) {
					low.set(frame.node, Math.min(low.get(frame.node)!, index.get(next)!));
				}
			} else {
				work.pop();
				const parent = work[work.length - 1];
				if (parent) low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!));
				if (low.get(frame.node) === index.get(frame.node)) {
					const component: string[] = [];
					let member: string;
					do {
						member = stack.pop()!;
						onStack.delete(member);
						component.push(member);
					} while (member !== frame.node);
					if (component.length > 1) result.push(component.sort(compareCodeUnits));
				}
			}
		}
	}
	return result.sort((a, b) => compareCodeUnits(a[0] ?? '', b[0] ?? ''));
}

/**
 * Undirected connected components over `neighbors`, members sorted, the result
 * ordered by size descending then first member.
 *
 * RED STUB: deliberately wrong values (one group per note); GREEN replaces the body.
 */
export function connectedComponents(
	nodes: readonly string[],
	neighbors: (node: string) => readonly string[],
): string[][] {
	const components: string[][] = [];
	for (const node of nodes) components.push([node, ...neighbors(node)]);
	return components;
}

/**
 * Articulation points of the undirected projection, each mapped to the size of
 * the largest component its removal separates.
 *
 * RED STUB: deliberately wrong values (every note reported with its degree);
 * GREEN replaces the body.
 */
export function articulationPoints(
	nodes: readonly string[],
	neighbors: (node: string) => readonly string[],
): Map<string, number> {
	const result = new Map<string, number>();
	for (const node of nodes) result.set(node, neighbors(node).length);
	return result;
}

/**
 * Fills the shared degree maps and topology indexes from the view's cached
 * adjacency in one pass over the notes.
 */
export function prepareDerived(graph: GraphView): DerivedIndexes {
	const outDegree = new Map<string, number>();
	const inDegree = new Map<string, number>();
	for (const path of graph.sortedNotes) {
		outDegree.set(path, graph.outDegree(path));
		inDegree.set(path, graph.inDegree(path));
	}
	const neighbors = (node: string): readonly string[] => [...graph.out(node), ...graph.in(node)];
	return {
		sortedNotes: graph.sortedNotes,
		outDegree,
		inDegree,
		stronglyConnected: stronglyConnected(graph.sortedNotes, graph.out),
		components: connectedComponents(graph.sortedNotes, neighbors),
		articulation: articulationPoints(graph.sortedNotes, neighbors),
	};
}
