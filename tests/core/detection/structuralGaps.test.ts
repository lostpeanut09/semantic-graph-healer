import { describe, expect, it } from 'vitest';
import { DEFAULT_CONSTANTS } from '../../../src/core/detection/constants';
import { createDetectionContext } from '../../../src/core/detection/context';
import { structuralGaps } from '../../../src/core/detection/detectors/structuralGaps';
import { createGraphView } from '../../../src/core/detection/graphView';
import { findingId } from '../../../src/core/detection/id';
import type { Finding } from '../../../src/core/detection/types';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import { buildScenario, type ScenarioName } from '../../fixtures/detectionScenarios';

/**
 * structuralGaps.test.ts - DET-03: the direct-edge bypass search over a note-only
 * graph, its hub guard and per-pair cap, and the triple-relink suggestion.
 */

/** A resolved body edge with the adapter's defaults. */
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

/** A zero-padded name so sorted adjacency order is the numeric order. */
function name(prefix: string, index: number): string {
	return `${prefix}${String(index).padStart(2, '0')}.md`;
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

/** Runs the structural-gap detector over a raw edge list. */
function detect(edges: readonly TypedEdge[]): readonly Finding[] {
	return structuralGaps.detect(
		createDetectionContext({ graph: createGraphView(stateWith(edges)), now: 1 }),
	);
}

/** Runs the structural-gap detector over one named mock-vault scenario. */
function detectScenario(scenario: ScenarioName): readonly Finding[] {
	const built = buildScenario(scenario);
	const edges = [...built.edges.values()].flat();
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...built.facts.keys()].map((path) => ({
			path,
			edges: [...(built.edges.get(path) ?? [])],
		})),
		deletes: [],
	});
	return structuralGaps.detect(
		createDetectionContext({ graph: createGraphView(state), now: 1 }),
	);
}

/**
 * A pair (a.md -> c.md) whose out(a) and in(c) sizes are exactly
 * `outSize`/`inSize`, sharing `shared` middle notes.
 */
function pairEdges(outSize: number, inSize: number, shared: number): TypedEdge[] {
	const edges: TypedEdge[] = [edge('a.md', 'c.md')];
	const outs: string[] = [];
	const ins: string[] = [];
	for (let i = 0; i < outSize - 1; i++) outs.push(name('out', i));
	for (let i = 0; i < inSize - 1; i++) ins.push(name('in', i));
	for (let i = 0; i < shared; i++) {
		const middle = name('mid', i);
		outs[i] = middle;
		ins[i] = middle;
	}
	for (const target of outs) edges.push(edge('a.md', target));
	for (const origin of ins) edges.push(edge(origin, 'c.md'));
	return edges;
}

describe('DET-03 structural gap detector', () => {
	it('emits one finding per middle with a triple-relink suggestion', () => {
		const findings = detect([edge('a.md', 'c.md'), edge('a.md', 'b.md'), edge('b.md', 'c.md')]);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.kind).toBe('structural-gap');
		expect(finding?.notes).toEqual(['a.md', 'c.md']);
		expect(finding?.suggestion).toEqual({
			kind: 'triple-relink',
			payload: { source: 'a.md', middle: 'b.md', target: 'c.md' },
		});
		expect(finding?.explanation).toBe(
			'Direct link a.md → c.md bypasses the intermediate note b.md.',
		);
		expect(finding?.confidence).toBe(DEFAULT_CONSTANTS.confidences['structural-gap']);
	});

	it('gives every middle a stable, distinct id', () => {
		const findings = detect([
			edge('a.md', 'c.md'),
			edge('a.md', 'b.md'),
			edge('b.md', 'c.md'),
			edge('a.md', 'd.md'),
			edge('d.md', 'c.md'),
		]);
		expect(findings.map((finding) => finding.id)).toEqual([
			findingId('structural-gap', 'gap:b.md', ['a.md', 'c.md']),
			findingId('structural-gap', 'gap:d.md', ['a.md', 'c.md']),
		]);
	});

	it('collapses duplicate edges to one middle', () => {
		const findings = detect([
			edge('a.md', 'c.md'),
			edge('a.md', 'b.md'),
			edge('a.md', 'b.md'),
			edge('b.md', 'c.md'),
		]);
		expect(findings).toHaveLength(1);
	});

	it('reports nothing for a plain chain without a direct edge', () => {
		expect(detect([edge('a.md', 'b.md'), edge('b.md', 'c.md')])).toEqual([]);
	});

	it('reports nothing for a direct edge with no two-hop alternative', () => {
		expect(detect([edge('a.md', 'c.md')])).toEqual([]);
	});

	it('never reports an endpoint as a middle', () => {
		const findings = detect([
			edge('a.md', 'a.md'),
			edge('b.md', 'b.md'),
			edge('c.md', 'c.md'),
			edge('a.md', 'c.md'),
			edge('a.md', 'b.md'),
			edge('b.md', 'c.md'),
		]);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.notes).toEqual(['a.md', 'c.md']);
		expect(finding?.suggestion.payload).toEqual({
			source: 'a.md',
			middle: 'b.md',
			target: 'c.md',
		});
	});

	it('ignores a non-note attachment as a middle', () => {
		const state = createAnalysisState();
		applyDelta(state, {
			upserts: [
				{
					path: 'a.md',
					edges: [edge('a.md', 'c.md'), edge('a.md', 'image.png'), edge('a.md', 'b.md')],
				},
				{ path: 'b.md', edges: [edge('b.md', 'c.md')] },
				{ path: 'c.md', edges: [] },
			],
			deletes: [],
		});
		const findings = structuralGaps.detect(
			createDetectionContext({ graph: createGraphView(state), now: 1 }),
		);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.notes).toEqual(['a.md', 'c.md']);
		expect(finding?.suggestion.payload).toEqual({
			source: 'a.md',
			middle: 'b.md',
			target: 'c.md',
		});
	});

	it('skips a hub pair whose smaller adjacency exceeds the guard', () => {
		expect(detect(pairEdges(51, 60, 5))).toEqual([]);
		expect(detect(pairEdges(50, 60, 5))).toHaveLength(5);
	});

	it('caps middles per pair and lowers confidence when truncated', () => {
		const ten = detect(pairEdges(16, 16, 10));
		expect(ten).toHaveLength(DEFAULT_CONSTANTS.structuralGapMaxMiddles);
		expect(ten.every((finding) => finding.confidence === DEFAULT_CONSTANTS.confidences['structural-gap'])).toBe(true);
		const fifteen = detect(pairEdges(16, 16, 15));
		expect(fifteen).toHaveLength(DEFAULT_CONSTANTS.structuralGapMaxMiddles);
		expect(fifteen.every((finding) => finding.confidence === 0.4)).toBe(true);
	});

	it('sorts findings by source, target, then middle', () => {
		const findings = detect([
			edge('b.md', 'd.md'),
			edge('d.md', 'c.md'),
			edge('a.md', 'c.md'),
			edge('a.md', 'd.md'),
			edge('a.md', 'b.md'),
			edge('b.md', 'c.md'),
		]);
		expect(
			findings.map((finding) => [
				finding.notes[0] ?? '',
				finding.notes[1] ?? '',
				String(finding.suggestion.payload['middle']),
			]),
		).toEqual([
			['a.md', 'c.md', 'b.md'],
			['a.md', 'c.md', 'd.md'],
			['b.md', 'c.md', 'd.md'],
		]);
	});

	it('produces the same finding ids regardless of insertion order', () => {
		const edges = [
			edge('a.md', 'b.md'),
			edge('b.md', 'c.md'),
			edge('a.md', 'c.md'),
			edge('a.md', 'd.md'),
			edge('d.md', 'c.md'),
		];
		const forward = detect(edges).map((finding) => finding.id);
		const backward = detect([...edges].reverse()).map((finding) => finding.id);
		expect(forward).toHaveLength(2);
		expect(backward).toEqual(forward);
	});

	it('matches the mock-vault scenarios', () => {
		expect(detectScenario('gap-bypass').map((finding) => finding.kind)).toEqual([
			'structural-gap',
		]);
		expect(detectScenario('gap-plain-chain')).toEqual([]);
	});
});
