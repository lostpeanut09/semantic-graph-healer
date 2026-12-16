import { describe, expect, it } from 'vitest';
import { DEFAULT_CONSTANTS } from '../../../src/core/detection/constants';
import { createDetectionContext } from '../../../src/core/detection/context';
import { cycles } from '../../../src/core/detection/detectors/cycles';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import { findingId } from '../../../src/core/detection/id';
import type { DetectionOptions, Finding } from '../../../src/core/detection/types';
import type { NoteFacts } from '../../../src/model/noteFacts';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import {
	buildScenario,
	type DetectionScenario,
	type ScenarioName,
} from '../../fixtures/detectionScenarios';

/**
 * cycles.test.ts - DET-05: SCCs of two or more notes and self-loops become
 * cycle findings with a deterministic break-cycle repair, and the traversal
 * survives a vault-sized chain.
 */

const SCALE_MODE = (import.meta as { env?: { MODE?: string } }).env?.MODE === 'scale';
const CHAIN_LENGTH = SCALE_MODE ? 100_000 : 50_000;

/** An adapter-shaped edge with every field defaulted. */
function edge(source: string, target: string | null, extra: Partial<TypedEdge> = {}): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target === null ? 'missing' : target.replace(/\.md$/, ''),
		provenance: 'body',
		resolved: target !== null,
		...(target === null ? { unresolvedKind: 'doc' as const } : {}),
		...extra,
	};
}

/** Indexes edges into a fresh AnalysisState, registering every endpoint as a note. */
function stateWith(edges: readonly TypedEdge[]): AnalysisState {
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

/** One note's facts with every field defaulted from its path. */
function facts(path: string, extra: Partial<NoteFacts> = {}): NoteFacts {
	const file = path.split('/').pop() ?? path;
	return {
		path,
		name: file.replace(/\.md$/, ''),
		folder: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '',
		tags: [],
		frontmatter: { multiValueKeys: [], scalars: {} },
		mtime: 0,
		...extra,
		headings: extra.headings ?? [],
	};
}

/** Folder facts for every note in an edge list. */
function foldersOf(edges: readonly TypedEdge[], folder: (path: string) => string): Map<string, NoteFacts> {
	const notes = new Map<string, NoteFacts>();
	for (const record of edges) {
		notes.set(record.source, facts(record.source, { folder: folder(record.source) }));
		if (record.target !== null) {
			notes.set(record.target, facts(record.target, { folder: folder(record.target) }));
		}
	}
	return notes;
}

/** The graph view over a raw edge list. */
function viewOf(edges: readonly TypedEdge[]): GraphView {
	return createGraphView(stateWith(edges));
}

/** Runs the cycle detector over a raw edge list. */
function detect(
	edges: readonly TypedEdge[],
	options: DetectionOptions = {},
	notes?: ReadonlyMap<string, NoteFacts>,
): readonly Finding[] {
	return cycles.detect(createDetectionContext({ graph: viewOf(edges), notes, options, now: 1 }));
}

/** The mock-vault scenario as an indexed state: every fact path is upserted, edge-less ones included. */
function stateFromScenario(scenario: DetectionScenario): AnalysisState {
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...scenario.facts.keys()].map((path) => ({
			path,
			edges: [...(scenario.edges.get(path) ?? [])],
		})),
		deletes: [],
	});
	return state;
}

/** Runs the detector over one named mock-vault scenario. */
function detectScenario(name: ScenarioName): readonly Finding[] {
	return cycles.detect(
		createDetectionContext({ graph: createGraphView(stateFromScenario(buildScenario(name))), now: 1 }),
	);
}

/** A one-directional chain of `length` notes: the recursion trap at vault scale. */
function chainState(length: number): AnalysisState {
	const upserts: { path: string; edges: TypedEdge[] }[] = [];
	for (let i = 0; i < length; i++) {
		const path = `chain${String(i).padStart(6, '0')}.md`;
		const next = i + 1 < length ? `chain${String(i + 1).padStart(6, '0')}.md` : null;
		upserts.push({ path, edges: next === null ? [] : [edge(path, next)] });
	}
	const state = createAnalysisState();
	applyDelta(state, { upserts, deletes: [] });
	return state;
}

describe('DET-05 cycle detector', () => {
	it('reports a two-note cycle with a deterministic break suggestion', () => {
		const findings = detect([edge('a.md', 'b.md'), edge('b.md', 'a.md')]);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.kind).toBe('cycle');
		expect(finding?.id).toBe(findingId('cycle', 'a.md\u0000b.md', ['a.md', 'b.md']));
		expect(finding?.confidence).toBe(DEFAULT_CONSTANTS.confidences.cycle);
		expect(finding?.notes).toEqual(['a.md', 'b.md']);
		expect(finding?.explanation).toBe('Cycle among 2 notes: a.md → b.md.');
		expect(finding?.suggestion).toEqual({
			kind: 'break-cycle',
			payload: { remove: { source: 'a.md', target: 'b.md' } },
		});
	});

	it('reports a three-note cycle as one finding with sorted members', () => {
		const findings = detect([edge('b.md', 'c.md'), edge('c.md', 'a.md'), edge('a.md', 'b.md')]);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.notes).toEqual(['a.md', 'b.md', 'c.md']);
		expect(findings[0]?.id).toBe(findingId('cycle', 'a.md\u0000b.md\u0000c.md', ['a.md', 'b.md', 'c.md']));
	});

	it('caps the explanation member list at five and counts the rest', () => {
		const ring = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'f.md'];
		const edges = ring.map((path, i) => edge(path, ring[(i + 1) % ring.length] ?? path));
		expect(detect(edges)[0]?.explanation).toBe(
			'Cycle among 6 notes: a.md → b.md → c.md → d.md → e.md and 1 more.',
		);
	});

	it('reports a self-loop separately with a self removal', () => {
		const findings = detect([edge('a.md', 'a.md')]);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.id).toBe(findingId('cycle', 'self', ['a.md']));
		expect(finding?.notes).toEqual(['a.md']);
		expect(finding?.suggestion).toEqual({
			kind: 'break-cycle',
			payload: { remove: { source: 'a.md', target: 'a.md' } },
		});
	});

	it('stays silent on an acyclic chain', () => {
		expect(detect([edge('a.md', 'b.md'), edge('b.md', 'c.md')])).toEqual([]);
	});

	it('reports two disjoint cycles as two findings in member order', () => {
		const findings = detect([
			edge('c.md', 'd.md'),
			edge('d.md', 'c.md'),
			edge('a.md', 'b.md'),
			edge('b.md', 'a.md'),
		]);
		expect(findings.map((finding) => finding.notes)).toEqual([
			['a.md', 'b.md'],
			['c.md', 'd.md'],
		]);
	});

	it('names the lexicographically first internal edge, not the first stored edge', () => {
		const edges = [edge('a.md', 'c.md'), edge('c.md', 'a.md'), edge('a.md', 'b.md'), edge('b.md', 'a.md')];
		const suggestion = detect(edges)[0]?.suggestion;
		expect(suggestion).toEqual({
			kind: 'break-cycle',
			payload: { remove: { source: 'a.md', target: 'b.md' } },
		});
		// Same edges, reversed insertion order: identical repair.
		expect(detect([...edges].reverse())[0]?.suggestion).toEqual(suggestion);
	});

	it('produces the same finding ids regardless of insertion order', () => {
		const edges = [edge('b.md', 'c.md'), edge('c.md', 'a.md'), edge('a.md', 'b.md'), edge('d.md', 'd.md')];
		const forward = detect(edges).map((finding) => finding.id);
		const backward = detect([...edges].reverse()).map((finding) => finding.id);
		expect(forward).toHaveLength(2);
		expect(backward).toEqual(forward);
	});

	it('folder scope splits a cross-folder cycle while vault scope reports it', () => {
		const edges = [edge('x/a.md', 'y/b.md'), edge('y/b.md', 'x/a.md')];
		const notes = foldersOf(edges, (path) => (path.startsWith('x/') ? 'x' : 'y'));
		expect(detect(edges)).toHaveLength(1);
		expect(detect(edges, { cycleScope: 'folder' }, notes)).toEqual([]);
	});

	it('folder scope keeps a cycle inside one folder', () => {
		const edges = [edge('x/a.md', 'x/b.md'), edge('x/b.md', 'x/a.md')];
		const notes = foldersOf(edges, () => 'x');
		const findings = detect(edges, { cycleScope: 'folder' }, notes);
		expect(findings.map((finding) => finding.notes)).toEqual([['x/a.md', 'x/b.md']]);
	});

	it('matches the mock-vault scenarios', () => {
		expect(detectScenario('cycle-two').map((finding) => finding.kind)).toEqual(['cycle']);
		expect(detectScenario('cycle-none')).toEqual([]);
	});

	it(`completes a ${CHAIN_LENGTH}-note chain without a stack overflow`, () => {
		const context = createDetectionContext({ graph: createGraphView(chainState(CHAIN_LENGTH)), now: 1 });
		expect(context.derived.stronglyConnected).toEqual([]);
		expect(cycles.detect(context)).toEqual([]);
	});
});
