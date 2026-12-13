import { describe, expect, it } from 'vitest';
import { DEFAULT_CONSTANTS } from '../../../src/core/detection/constants';
import { createDetectionContext } from '../../../src/core/detection/context';
import { bridgeNotes } from '../../../src/core/detection/detectors/bridgeNotes';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import { compareCodeUnits, findingId } from '../../../src/core/detection/id';
import type { Finding } from '../../../src/core/detection/types';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import {
	buildScenario,
	type DetectionScenario,
	type ScenarioName,
} from '../../fixtures/detectionScenarios';

/**
 * bridgeNotes.test.ts - DET-11: every articulation point of the undirected note
 * projection becomes a bridge-note finding whose confidence scales with the
 * largest separated component, capped at the 100 highest-impact bridges.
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

/** Runs the bridge detector over a raw edge list. */
function detect(edges: readonly TypedEdge[]): readonly Finding[] {
	return bridgeNotes.detect(createDetectionContext({ graph: createGraphView(stateOf(edges)), now: 1 }));
}

/** The mock-vault scenario as an indexed state: every fact path is upserted, edge-less ones included. */
function stateFromScenario(scenario: DetectionScenario): AnalysisState {
	const entries: (readonly [string, readonly TypedEdge[]])[] = [];
	for (const path of scenario.facts.keys()) entries.push([path, scenario.edges.get(path) ?? []]);
	return stateWith(entries);
}

/** Runs the detector over one named mock-vault scenario. */
function detectScenario(name: ScenarioName): readonly Finding[] {
	return bridgeNotes.detect(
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

/** A one-way chain of `length` notes: enough articulation points to exercise the cap. */
function chainEdges(length: number): TypedEdge[] {
	const edges: TypedEdge[] = [];
	for (let i = 0; i < length - 1; i++) {
		edges.push(
			edge(`n${String(i).padStart(3, '0')}.md`, `n${String(i + 1).padStart(3, '0')}.md`),
		);
	}
	return edges;
}

describe('DET-11 bridge-note detector', () => {
	it('reports a note joining two 2-note clusters with impact-scaled confidence', () => {
		const findings = detect([
			edge('a.md', 'b.md'),
			edge('b.md', 'm.md'),
			edge('m.md', 'c.md'),
			edge('c.md', 'd.md'),
		]);
		const bridge = findings.find((finding) => finding.notes[0] === 'm.md');
		expect(bridge?.confidence).toBe(0.66); // round3(0.5 + 0.4 * 2 / 5)
		// Five notes: m separates 2, b and c each separate 3.
		expect(findings.map((finding) => finding.notes[0])).toEqual(['b.md', 'c.md', 'm.md']);
		expect(bridge?.kind).toBe('bridge-note');
		expect(bridge?.id).toBe(findingId('bridge-note', '', ['m.md']));
		expect(bridge?.explanation).toBe(
			'Removing this note separates up to 2 notes from the rest of the vault.',
		);
		expect(bridge?.suggestion).toEqual({
			kind: 'strengthen-bridge',
			payload: { note: 'm.md', components: [2] },
		});
	});

	it('sorts the payload components descending', () => {
		const finding = detect([
			edge('a.md', 'b.md'),
			edge('b.md', 'm.md'),
			edge('m.md', 'c.md'),
			edge('c.md', 'd.md'),
		]).find((candidate) => candidate.notes[0] === 'm.md');
		const components = finding?.suggestion.payload.components as number[];
		expect(components).toEqual([...components].sort((a, b) => b - a));
	});

	it('never reports a leaf: a star reports only its center', () => {
		const leaves = ['l1.md', 'l2.md', 'l3.md', 'l4.md'];
		const findings = detect(leaves.map((leaf) => edge('center.md', leaf)));
		expect(findings.map((finding) => finding.notes[0])).toEqual(['center.md']);
		expect(findings[0]?.confidence).toBe(0.58); // round3(0.5 + 0.4 * 1 / 5)
	});

	it('reports no bridge in a cycle', () => {
		expect(detect([edge('a.md', 'b.md'), edge('b.md', 'c.md'), edge('c.md', 'a.md')])).toEqual([]);
	});

	it('returns nothing for an empty graph', () => {
		expect(detect([])).toEqual([]);
	});

	it('caps at the bridge cap keeping the highest-impact entries', () => {
		const context = createDetectionContext({
			graph: createGraphView(stateOf(chainEdges(302))),
			now: 1,
		});
		const findings = bridgeNotes.detect(context);
		const expected = [...context.derived.articulation]
			.sort((a, b) => b[1] - a[1] || compareCodeUnits(a[0], b[0]))
			.slice(0, DEFAULT_CONSTANTS.bridgeCap)
			.map(([path]) => path);
		expect(findings).toHaveLength(DEFAULT_CONSTANTS.bridgeCap);
		expect(findings.map((finding) => finding.notes[0])).toEqual(expected);
	});

	it('breaks equal separated sizes by path', () => {
		// Six-note chain: n001 and n004 separate 4, n002 and n003 separate 3.
		const findings = detect(chainEdges(6));
		expect(findings.map((finding) => finding.notes[0])).toEqual([
			'n001.md',
			'n004.md',
			'n002.md',
			'n003.md',
		]);
	});

	it('rounds confidence to three decimals', () => {
		// Seven-note chain: n001 separates 5, so 0.5 + 0.4 * 5 / 7 = 0.785714... -> 0.786.
		const findings = detect(chainEdges(7));
		expect(findings[0]?.notes[0]).toBe('n001.md');
		expect(findings[0]?.confidence).toBe(0.786);
	});

	it('matches the mock-vault scenarios', () => {
		expect(detectScenario('bridge-note-positive').map((finding) => finding.kind)).toEqual([
			'bridge-note',
		]);
		expect(detectScenario('bridge-note-negative')).toEqual([]);
	});

	it('produces the same findings regardless of insertion order', () => {
		const edges = [
			edge('a.md', 'b.md'),
			edge('b.md', 'm.md'),
			edge('m.md', 'c.md'),
			edge('c.md', 'd.md'),
		];
		const forward = detect(edges).map((finding) => finding.id);
		expect(detect([...edges].reverse()).map((finding) => finding.id)).toEqual(forward);
	});

	it('reads only the prepared articulation index, never the graph', () => {
		const { view, calls, reset } = countingView(
			stateOf([edge('a.md', 'b.md'), edge('b.md', 'c.md'), edge('c.md', 'd.md')]),
		);
		const context = createDetectionContext({ graph: view, now: 1 });
		reset();
		bridgeNotes.detect(context);
		expect(calls()).toBe(0);
	});
});
