import { describe, expect, it } from 'vitest';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import { createDetectionContext } from '../../../src/core/detection/context';
import { blackHoles } from '../../../src/core/detection/detectors/blackHoles';
import { createGraphView } from '../../../src/core/detection/graphView';
import type { DetectionOptions, Finding } from '../../../src/core/detection/types';
import { buildScenario, type DetectionScenario } from '../../fixtures/detectionScenarios';

/**
 * blackHoles.test.ts - DET-06: a sink is a note that only receives note links,
 * above the configurable in-degree threshold; unique sources, capped samples
 * and note-only adjacency make it deterministic.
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

/**
 * `inbound` distinct sources linking to hub.md (each `duplicate` times);
 * optionally the hub links out to exit.md.
 */
function hubState(
	inbound: number,
	{ outbound = false, duplicate = 1 }: { outbound?: boolean; duplicate?: number } = {},
): AnalysisState {
	const entries: (readonly [string, readonly TypedEdge[]])[] = [];
	for (let i = 0; i < inbound; i++) {
		const source = `src${String(i).padStart(2, '0')}.md`;
		entries.push([source, Array.from({ length: duplicate }, () => edge(source, 'hub.md'))]);
	}
	entries.push(['hub.md', outbound ? [edge('hub.md', 'exit.md')] : []]);
	if (outbound) entries.push(['exit.md', []]);
	return stateWith(entries);
}

/** Runs the sink detector over a state with optional detection options. */
function detectBlackHoles(state: AnalysisState, options: DetectionOptions = {}): readonly Finding[] {
	return blackHoles.detect(createDetectionContext({ graph: createGraphView(state), options, now: 1 }));
}

/** The finding kinds of one scenario, in detector order. */
function kindsOf(scenario: DetectionScenario): string[] {
	return detectBlackHoles(stateFromScenario(scenario)).map((finding) => finding.kind);
}

describe('DET-06 black hole detector', () => {
	it('flags a sink at the in-degree threshold but not below it', () => {
		const findings = detectBlackHoles(hubState(10));
		expect(findings).toHaveLength(1);
		expect(detectBlackHoles(hubState(9))).toHaveLength(0);
	});

	it('never flags a note with an outgoing note link', () => {
		expect(detectBlackHoles(hubState(20, { outbound: true }))).toEqual([]);
	});

	it('counts unique sources, not duplicate edges', () => {
		const duplicated = hubState(5, { duplicate: 2 });
		expect(detectBlackHoles(duplicated)).toHaveLength(0);
		const findings = detectBlackHoles(duplicated, { blackHoleMinInDegree: 5 });
		expect(findings).toHaveLength(1);
		expect(findings[0]?.explanation).toContain('5 notes link here');
	});

	it('caps the inbound sample at five sorted neighbors', () => {
		const [finding] = detectBlackHoles(hubState(12));
		expect(finding?.suggestion).toEqual({
			kind: 'add-outgoing-links',
			payload: {
				note: 'hub.md',
				inboundSample: ['src00.md', 'src01.md', 'src02.md', 'src03.md', 'src04.md'],
			},
		});
	});

	it('reads the threshold from the options', () => {
		expect(detectBlackHoles(hubState(3))).toHaveLength(0);
		expect(detectBlackHoles(hubState(3), { blackHoleMinInDegree: 3 })).toHaveLength(1);
	});

	it('ignores broken inbound links', () => {
		const entries: (readonly [string, readonly TypedEdge[]])[] = [];
		for (let i = 0; i < 10; i++) {
			const source = `src${String(i).padStart(2, '0')}.md`;
			entries.push([source, [edge(source, null, { linktext: 'hub' })]]);
		}
		entries.push(['hub.md', []]);
		expect(detectBlackHoles(stateWith(entries))).toEqual([]);
	});

	it('states the inbound count and that the note links out to none', () => {
		const [finding] = detectBlackHoles(hubState(10));
		expect(finding?.notes).toEqual(['hub.md']);
		expect(finding?.explanation).toBe('10 notes link here; this note links out to none.');
	});

	it('matches the mock-vault scenarios', () => {
		expect(kindsOf(buildScenario('black-hole'))).toEqual(['black-hole']);
		expect(kindsOf(buildScenario('black-hole-with-outlink'))).toEqual([]);
	});

	it('produces the same finding ids regardless of insertion order', () => {
		const forward = hubState(11);
		const reversed = createAnalysisState();
		applyDelta(reversed, {
			upserts: [
				...Array.from({ length: 11 }, (_, i) => {
					const source = `src${String(10 - i).padStart(2, '0')}.md`;
					return { path: source, edges: [edge(source, 'hub.md')] };
				}),
				{ path: 'hub.md', edges: [] },
			],
			deletes: [],
		});
		const a = detectBlackHoles(forward).map((finding) => finding.id);
		const b = detectBlackHoles(reversed).map((finding) => finding.id);
		expect(a).toHaveLength(1);
		expect(a).toEqual(b);
	});
});
