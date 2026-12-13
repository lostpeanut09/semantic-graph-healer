import { describe, expect, it } from 'vitest';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import { createDetectionContext } from '../../../src/core/detection/context';
import { brokenLinks } from '../../../src/core/detection/detectors/brokenLinks';
import { createGraphView } from '../../../src/core/detection/graphView';
import type { DetectionOptions, Finding } from '../../../src/core/detection/types';
import { buildScenario, type DetectionScenario } from '../../fixtures/detectionScenarios';

/**
 * brokenLinks.test.ts - DET-02: unresolved internal edges are grouped per
 * (source, linktext), counted, stably identified and never confused with
 * external URLs or resolved links.
 */

/** An adapter-shaped edge with every field defaulted. */
function edge(source: string, target: string | null, extra: Partial<TypedEdge> = {}): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target ?? 'missing',
		provenance: 'body',
		resolved: target !== null,
		...(target === null ? { unresolvedKind: 'doc' as const } : {}),
		...extra,
	};
}

/** Indexes entries into a fresh AnalysisState; an empty edge list still registers the note. */
function stateWith(entries: readonly (readonly [string, readonly TypedEdge[]])[]): AnalysisState {
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: entries.map(([path, edges]) => ({ path, edges: [...edges] })),
		deletes: [],
	});
	return state;
}

/** The mock-vault scenario as an indexed state: every fact path is upserted, edge-less ones included. */
function stateFromScenario(scenario: DetectionScenario): AnalysisState {
	const entries: (readonly [string, readonly TypedEdge[]])[] = [];
	for (const path of scenario.facts.keys()) entries.push([path, scenario.edges.get(path) ?? []]);
	return stateWith(entries);
}

/** Runs the broken-link detector over a state with optional detection options. */
function detectBrokenLinks(state: AnalysisState, options: DetectionOptions = {}): readonly Finding[] {
	return brokenLinks.detect(createDetectionContext({ graph: createGraphView(state), options, now: 1 }));
}

/** The finding kinds of one scenario, in detector order. */
function kindsOf(scenario: DetectionScenario): string[] {
	return detectBrokenLinks(stateFromScenario(scenario)).map((finding) => finding.kind);
}

describe('DET-02 broken link detector', () => {
	it('groups two occurrences of one linktext from one source into one finding with a count', () => {
		const state = stateWith([
			[
				'a.md',
				[
					edge('a.md', null, { linktext: 'missing-note' }),
					edge('a.md', null, { linktext: 'missing-note' }),
				],
			],
		]);
		const findings = detectBrokenLinks(state);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.explanation).toContain('2 occurrences');
	});

	it('uses the singular for a single occurrence', () => {
		const state = stateWith([['a.md', [edge('a.md', null, { linktext: 'gone' })]]]);
		expect(detectBrokenLinks(state)[0]?.explanation).toContain('1 occurrence)');
	});

	it('emits one finding per distinct linktext with distinct ids', () => {
		const state = stateWith([
			['a.md', [edge('a.md', null, { linktext: 'one' }), edge('a.md', null, { linktext: 'two' })]],
		]);
		const findings = detectBrokenLinks(state);
		expect(findings).toHaveLength(2);
		expect(new Set(findings.map((finding) => finding.id)).size).toBe(2);
	});

	it('ignores external URLs', () => {
		const state = stateWith([
			['a.md', [edge('a.md', null, { linktext: 'https://example.com', unresolvedKind: 'external' })]],
		]);
		expect(detectBrokenLinks(state)).toEqual([]);
	});

	it('ignores resolved edges', () => {
		const state = stateWith([
			['a.md', [edge('a.md', 'b.md')]],
			['b.md', []],
		]);
		expect(detectBrokenLinks(state)).toEqual([]);
	});

	it('includes file-shaped unresolved linktexts', () => {
		const state = stateWith([
			['a.md', [edge('a.md', null, { linktext: 'diagram.png', unresolvedKind: 'file' })]],
		]);
		expect(detectBrokenLinks(state)).toHaveLength(1);
	});

	it('carries the source note, the linktext payload and a 120-character-truncated explanation', () => {
		const long = 'x'.repeat(200);
		const state = stateWith([['a.md', [edge('a.md', null, { linktext: long })]]]);
		const [finding] = detectBrokenLinks(state);
		expect(finding?.notes).toEqual(['a.md']);
		expect(finding?.suggestion).toEqual({
			kind: 'create-note',
			payload: { source: 'a.md', linktext: long },
		});
		expect(finding?.explanation).toContain(long.slice(0, 120));
		expect(finding?.explanation).not.toContain(long.slice(0, 121));
	});

	it('matches the mock-vault scenarios', () => {
		expect(kindsOf(buildScenario('broken-link-grouped'))).toEqual(['broken-link']);
		expect(kindsOf(buildScenario('broken-link-external-only'))).toEqual([]);
	});

	it('produces the same finding ids regardless of insertion order', () => {
		const first = stateWith([
			['x.md', [edge('x.md', null, { linktext: 'alpha' }), edge('x.md', null, { linktext: 'beta' })]],
			['y.md', [edge('y.md', null, { linktext: 'gamma' })]],
		]);
		const second = stateWith([
			['y.md', [edge('y.md', null, { linktext: 'gamma' })]],
			['x.md', [edge('x.md', null, { linktext: 'beta' }), edge('x.md', null, { linktext: 'alpha' })]],
		]);
		const a = detectBrokenLinks(first).map((finding) => finding.id);
		const b = detectBrokenLinks(second).map((finding) => finding.id);
		expect(a).toHaveLength(3);
		expect(a).toEqual(b);
	});
});
