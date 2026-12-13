import { describe, expect, it } from 'vitest';
import { DEFAULT_CONSTANTS } from '../../../src/core/detection/constants';
import { createDetectionContext } from '../../../src/core/detection/context';
import { isolatedClusters } from '../../../src/core/detection/detectors/isolatedClusters';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import { findingId } from '../../../src/core/detection/id';
import type { Finding } from '../../../src/core/detection/types';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import {
	buildScenario,
	type DetectionScenario,
	type ScenarioName,
} from '../../fixtures/detectionScenarios';

/**
 * isolatedClusters.test.ts - DET-14: every connected component of the
 * undirected note projection except the largest ("the vault's main body") is a
 * finding when it holds at least two notes; the finding keeps the full member
 * list for repair while the payload samples stay capped.
 */

/** An adapter-shaped resolved note edge with every field defaulted. */
function edge(source: string, target: string): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target.replace(/\.md$/, ''),
		provenance: 'body',
		resolved: true,
	};
}

/** Indexes entries into a fresh AnalysisState, registering every endpoint as a note. */
function stateWith(entries: readonly (readonly [string, readonly TypedEdge[]])[]): AnalysisState {
	const bySource = new Map<string, TypedEdge[]>();
	const register = (path: string): void => {
		if (!bySource.has(path)) bySource.set(path, []);
	};
	for (const [path, edges] of entries) {
		register(path);
		for (const record of edges) {
			register(record.source);
			if (record.target !== null) register(record.target);
			bySource.get(record.source)?.push(record);
		}
	}
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...bySource].map(([path, list]) => ({ path, edges: list })),
		deletes: [],
	});
	return state;
}

/** The indexed state over a raw edge list, every endpoint registered as a note. */
function stateOf(edges: readonly TypedEdge[]): AnalysisState {
	const bySource = new Map<string, TypedEdge[]>();
	const register = (path: string): void => {
		if (!bySource.has(path)) bySource.set(path, []);
	};
	for (const record of edges) {
		register(record.source);
		if (record.target !== null) register(record.target);
		bySource.get(record.source)?.push(record);
	}
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...bySource].map(([path, list]) => ({ path, edges: list })),
		deletes: [],
	});
	return state;
}

/** Runs the isolated-cluster detector over a raw edge list plus edge-less notes. */
function detect(
	edges: readonly TypedEdge[],
	isolated: readonly string[] = [],
): readonly Finding[] {
	const state = stateOf(edges);
	if (isolated.length > 0) {
		applyDelta(state, {
			upserts: isolated.map((path) => ({ path, edges: [] })),
			deletes: [],
		});
	}
	return isolatedClusters.detect(createDetectionContext({ graph: createGraphView(state), now: 1 }));
}

/** A one-way chain of `length` notes prefixed `prefix`. */
function chain(prefix: string, length: number): TypedEdge[] {
	const edges: TypedEdge[] = [];
	for (let i = 0; i < length - 1; i++) {
		edges.push(
			edge(`${prefix}${String(i).padStart(2, '0')}.md`, `${prefix}${String(i + 1).padStart(2, '0')}.md`),
		);
	}
	return edges;
}

/** The mock-vault scenario as an indexed state: every fact path is upserted, edge-less ones included. */
function stateFromScenario(scenario: DetectionScenario): AnalysisState {
	const entries: (readonly [string, readonly TypedEdge[]])[] = [];
	for (const path of scenario.facts.keys()) entries.push([path, scenario.edges.get(path) ?? []]);
	return stateWith(entries);
}

/** Runs the detector over one named mock-vault scenario. */
function detectScenario(name: ScenarioName): readonly Finding[] {
	return isolatedClusters.detect(
		createDetectionContext({ graph: createGraphView(stateFromScenario(buildScenario(name))), now: 1 }),
	);
}

/** A graph view whose traversal methods count their calls, to prove a detector re-traverses nothing. */
function countingView(state: AnalysisState): { view: GraphView; calls: () => number; reset: () => void } {
	const base = createGraphView(state);
	let count = 0;
	const counted = <T>(value: T): T => {
		count += 1;
		return value;
	};
	const view: GraphView = {
		...base,
		out: (path) => counted(base.out(path)),
		in: (path) => counted(base.in(path)),
		outDegree: (path) => counted(base.outDegree(path)),
		inDegree: (path) => counted(base.inDegree(path)),
		edgesFrom: (path) => counted(base.edgesFrom(path)),
	};
	return { view, calls: () => count, reset: () => { count = 0; } };
}

describe('DET-14 isolated-cluster detector', () => {
	it('reports a non-largest component of size 2 against the main body', () => {
		// z.md is a size-1 component: the orphan detector's job, never reported here.
		const findings = detect([...chain('m', 5), edge('x.md', 'y.md')], ['z.md']);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.kind).toBe('isolated-cluster');
		expect(finding?.id).toBe(findingId('isolated-cluster', '', ['x.md', 'y.md']));
		expect(finding?.confidence).toBe(DEFAULT_CONSTANTS.confidences['isolated-cluster']);
		expect(finding?.notes).toEqual(['x.md', 'y.md']);
		expect(finding?.explanation).toBe(
			'2 notes form a cluster disconnected from the main body of 5 notes.',
		);
		expect(finding?.suggestion).toEqual({
			kind: 'merge-cluster',
			payload: {
				size: 2,
				clusterSample: ['x.md', 'y.md'],
				mainBodySample: ['m00.md', 'm01.md', 'm02.md', 'm03.md', 'm04.md'],
			},
		});
	});

	it('skips the main body and every size-1 component', () => {
		const findings = detect(
			[...chain('m', 5), ...chain('c', 3), edge('solo.md', 'other.md')],
			['lonely.md'],
		);
		// Main body 5 skipped; the size-1 lonely note skipped; 3 and 2 reported.
		expect(findings.map((finding) => finding.notes.length)).toEqual([3, 2]);
	});

	it('caps the payload samples at 10 while notes keeps the full list', () => {
		const findings = detect([...chain('m', 12), ...chain('x', 12)]);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.notes).toHaveLength(12);
		expect(finding?.notes).toEqual([
			'x00.md', 'x01.md', 'x02.md', 'x03.md', 'x04.md', 'x05.md',
			'x06.md', 'x07.md', 'x08.md', 'x09.md', 'x10.md', 'x11.md',
		]);
		const payload = finding?.suggestion.payload as {
			size: number;
			clusterSample: readonly string[];
			mainBodySample: readonly string[];
		};
		expect(payload.size).toBe(12);
		expect(payload.clusterSample).toHaveLength(10);
		expect(payload.mainBodySample).toHaveLength(10);
		expect(payload.mainBodySample).toEqual([
			'm00.md', 'm01.md', 'm02.md', 'm03.md', 'm04.md',
			'm05.md', 'm06.md', 'm07.md', 'm08.md', 'm09.md',
		]);
	});

	it('emits findings in components order, largest isolated first', () => {
		const findings = detect([
			...chain('m', 10),
			...chain('d', 5),
			...chain('c', 3),
			edge('e0.md', 'e1.md'),
		]);
		expect(findings.map((finding) => finding.notes.length)).toEqual([5, 3, 2]);
	});

	it('keeps the full sorted member list in notes', () => {
		// The cluster is inserted in reverse path order; the component helper sorts members.
		const findings = detect([...chain('m', 3), edge('b.md', 'a.md')]);
		expect(findings[0]?.notes).toEqual(['a.md', 'b.md']);
	});

	it('returns nothing for a single connected body', () => {
		expect(detectScenario('single-body')).toEqual([]);
	});

	it('returns nothing when the vault is one component', () => {
		expect(detect([], ['only.md'])).toEqual([]);
	});

	it('matches the mock-vault scenarios', () => {
		expect(detectScenario('isolated-cluster').map((finding) => finding.kind)).toEqual([
			'isolated-cluster',
		]);
	});

	it('produces the same findings regardless of insertion order', () => {
		const edges = [...chain('m', 4), ...chain('x', 3), ...chain('y', 2)];
		const forward = detect(edges).map((finding) => finding.id);
		expect(detect([...edges].reverse()).map((finding) => finding.id)).toEqual(forward);
	});

	it('reads only the prepared components, never the graph', () => {
		const { view, calls, reset } = countingView(stateOf([...chain('m', 4), ...chain('x', 3)]));
		const context = createDetectionContext({ graph: view, now: 1 });
		reset();
		isolatedClusters.detect(context);
		expect(calls()).toBe(0);
	});
});
