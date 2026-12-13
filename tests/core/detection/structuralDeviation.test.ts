import { describe, expect, it } from 'vitest';
import { detectCommunities } from '../../../src/core/detection/communities';
import { DEFAULT_CONSTANTS } from '../../../src/core/detection/constants';
import { createDetectionContext, type DetectionContext } from '../../../src/core/detection/context';
import { structuralDeviation } from '../../../src/core/detection/detectors/structuralDeviation';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import { findingId } from '../../../src/core/detection/id';
import type { Finding } from '../../../src/core/detection/types';
import type { NoteFacts } from '../../../src/model/noteFacts';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import {
	buildScenario,
	type DetectionScenario,
	type ScenarioName,
} from '../../fixtures/detectionScenarios';

/**
 * structuralDeviation.test.ts - DET-15: a community of size >= 2 whose dominant
 * folder share is below 0.5 is a finding with a consolidate-folder suggestion;
 * the partition is injected, never computed by the detector.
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

/** One note's facts with the folder as the only varying field. */
function facts(path: string, folder: string): NoteFacts {
	return {
		path,
		name: path.replace(/\.md$/, ''),
		folder,
		tags: [],
		frontmatter: { multiValueKeys: [], scalars: {} },
		mtime: 0,
	};
}

/** A context over the union of the given notes, edges and partition keys. */
function contextOf(spec: {
	readonly notes?: readonly NoteFacts[];
	readonly communities?: ReadonlyMap<string, number>;
	readonly edges?: readonly TypedEdge[];
}): DetectionContext {
	const paths = new Set<string>();
	const bySource = new Map<string, TypedEdge[]>();
	const register = (path: string): void => {
		paths.add(path);
		if (!bySource.has(path)) bySource.set(path, []);
	};
	for (const entry of spec.notes ?? []) register(entry.path);
	for (const note of spec.communities?.keys() ?? []) register(note);
	for (const record of spec.edges ?? []) {
		register(record.source);
		if (record.target !== null) register(record.target);
		bySource.get(record.source)?.push(record);
	}
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...paths].map((path) => ({ path, edges: bySource.get(path) ?? [] })),
		deletes: [],
	});
	return createDetectionContext({
		graph: createGraphView(state),
		...(spec.notes ? { notes: new Map(spec.notes.map((entry) => [entry.path, entry])) } : {}),
		...(spec.communities ? { communities: spec.communities } : {}),
		now: 1,
	});
}

/** One community described as [note, folder] pairs, in the order given. */
type CommunitySpec = readonly (readonly [note: string, folder: string])[];

/** Runs the detector with each argument as one injected community (index = community id). */
function detect(...communities: CommunitySpec[]): readonly Finding[] {
	const notes: NoteFacts[] = [];
	const partition = new Map<string, number>();
	communities.forEach((members, index) => {
		for (const [path, folder] of members) {
			notes.push(facts(path, folder));
			partition.set(path, index);
		}
	});
	return structuralDeviation.detect(contextOf({ notes, communities: partition }));
}

/** The indexed state over a scenario's edges, every fact path registered as a note. */
function stateFromScenario(scenario: DetectionScenario): AnalysisState {
	const entries: (readonly [string, readonly TypedEdge[]])[] = [];
	for (const path of scenario.facts.keys()) entries.push([path, scenario.edges.get(path) ?? []]);
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: entries.map(([path, edges]) => ({ path, edges: [...edges] })),
		deletes: [],
	});
	return state;
}

/** Runs the detector over one named mock-vault scenario through the default partition. */
function detectScenario(name: ScenarioName): readonly Finding[] {
	const scenario = buildScenario(name);
	const notes = new Map<string, NoteFacts>(
		[...scenario.facts].map(([path, entry]) => [path, entry as NoteFacts]),
	);
	return structuralDeviation.detect(
		createDetectionContext({ graph: createGraphView(stateFromScenario(scenario)), notes, now: 1 }),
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
	return {
		view,
		calls: () => count,
		reset: () => {
			count = 0;
		},
	};
}

describe('DET-15 structural-deviation detector', () => {
	it('fires on a 6-member community scattered 2/2/2 across three folders', () => {
		const findings = detect([
			['a.md', 'x'],
			['b.md', 'x'],
			['c.md', 'y'],
			['d.md', 'y'],
			['e.md', 'z'],
			['f.md', 'z'],
		]);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		const members = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'f.md'];
		expect(finding?.kind).toBe('structural-deviation');
		expect(finding?.id).toBe(findingId('structural-deviation', '', members));
		expect(finding?.confidence).toBe(DEFAULT_CONSTANTS.confidences['structural-deviation']);
		expect(finding?.notes).toEqual(members);
		expect(finding?.explanation).toBe(
			'Community of 6 notes spans 3 folders; no folder holds half of it.',
		);
		expect(finding?.suggestion).toEqual({
			kind: 'consolidate-folder',
			payload: { dominantFolder: 'x', folderCount: 3, sample: members },
		});
	});

	it('does not fire when one folder holds most of the community', () => {
		const findings = detect([
			['a.md', 'topic'],
			['b.md', 'topic'],
			['c.md', 'topic'],
			['d.md', 'topic'],
			['e.md', 'topic'],
			['f.md', 'other'],
		]);
		// 5/6 = 0.833, well over the boundary.
		expect(findings).toEqual([]);
	});

	it('never fires for a size-1 community', () => {
		expect(detect([['a.md', 'x']])).toEqual([]);
	});

	it('breaks the dominant-folder tie on the code-unit smallest folder name', () => {
		// b precedes a in insertion order; 2/2/1 fires and the tie must resolve to a.
		const findings = detect([
			['b1.md', 'b'],
			['b2.md', 'b'],
			['a1.md', 'a'],
			['a2.md', 'a'],
			['c1.md', 'c'],
		]);
		expect(findings).toHaveLength(1);
		const payload = findings[0]?.suggestion.payload as {
			dominantFolder: string;
			folderCount: number;
		};
		expect(payload.dominantFolder).toBe('a');
		expect(payload.folderCount).toBe(3);
	});

	it('skips a community whose members all lack facts', () => {
		const partition = new Map([
			['a.md', 0],
			['b.md', 0],
		]);
		expect(structuralDeviation.detect(contextOf({ communities: partition }))).toEqual([]);
	});

	it('counts missing-fact members toward size but not toward a folder', () => {
		const partition = new Map([
			['a.md', 0],
			['b.md', 0],
			['c.md', 0],
		]);
		const findings = structuralDeviation.detect(
			contextOf({ notes: [facts('a.md', 'x')], communities: partition }),
		);
		// 1/3 = 0.333: the two factless members enlarge the denominator.
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.notes).toEqual(['a.md', 'b.md', 'c.md']);
		expect(finding?.explanation).toBe(
			'Community of 3 notes spans 1 folders; no folder holds half of it. 2 members have no facts and count toward size only.',
		);
		const payload = finding?.suggestion.payload as { dominantFolder: string; folderCount: number };
		expect(payload.dominantFolder).toBe('x');
		expect(payload.folderCount).toBe(1);
	});

	it('caps the payload sample at 10 while notes keeps the full list', () => {
		const members = Array.from({ length: 12 }, (_, i) => [
			`n${String(i).padStart(2, '0')}.md`,
			`folder-${String(i).padStart(2, '0')}`,
		] as const);
		const findings = detect(members);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.notes).toHaveLength(12);
		const payload = finding?.suggestion.payload as { sample: readonly string[] };
		expect(payload.sample).toHaveLength(10);
		expect(payload.sample).toEqual(members.slice(0, 10).map(([path]) => path));
	});

	it('keeps the 0.5 boundary strict', () => {
		// Exactly half: 2/4 = 0.5 - no finding.
		expect(
			detect([
				['a.md', 'x'],
				['b.md', 'x'],
				['c.md', 'y'],
				['d.md', 'y'],
			]),
		).toEqual([]);
		// Just below: 499/1000 = 0.499 - one finding.
		const thousand: (readonly [string, string])[] = [];
		for (let i = 0; i < 1000; i++) {
			const folder = i < 499 ? 'a' : i < 749 ? 'b' : 'c';
			thousand.push([`n${String(i).padStart(4, '0')}.md`, folder]);
		}
		expect(detect(thousand)).toHaveLength(1);
	});

	it('emits findings sorted by first member regardless of community order', () => {
		const findings = detect(
			[
				['m.md', 'x'],
				['n.md', 'y'],
			],
			[
				['a.md', 'x'],
				['b.md', 'y'],
			],
		);
		expect(findings.map((finding) => finding.notes[0])).toEqual(['a.md', 'm.md']);
	});

	it('matches the mock-vault scenarios', () => {
		expect(detectScenario('deviation-scattered').map((finding) => finding.kind)).toEqual([
			'structural-deviation',
		]);
		expect(detectScenario('deviation-consolidated')).toEqual([]);
	});

	it('keeps an injected partition verbatim', () => {
		const injected = new Map([
			['a.md', 7],
			['b.md', 7],
		]);
		const context = contextOf({
			notes: [facts('a.md', 'x'), facts('b.md', 'y')],
			communities: injected,
		});
		expect(context.communities).toBe(injected);
	});

	it('defaults the partition to detectCommunities(graph)', () => {
		const context = contextOf({ edges: [edge('a.md', 'b.md'), edge('b.md', 'c.md')] });
		expect(context.communities).toStrictEqual(detectCommunities(context.graph));
		expect(context.communities.size).toBeGreaterThan(0);
	});

	it('reads only the injected partition, never the graph', () => {
		const { view, calls, reset } = countingView(
			(() => {
				const state = createAnalysisState();
				applyDelta(state, {
					upserts: [
						{ path: 'a.md', edges: [edge('a.md', 'b.md')] },
						{ path: 'b.md', edges: [] },
					],
					deletes: [],
				});
				return state;
			})(),
		);
		const context = createDetectionContext({
			graph: view,
			notes: new Map([
				['a.md', facts('a.md', 'x')],
				['b.md', facts('b.md', 'y')],
			]),
			communities: new Map([
				['a.md', 0],
				['b.md', 0],
			]),
			now: 1,
		});
		reset();
		structuralDeviation.detect(context);
		expect(calls()).toBe(0);
	});
});
