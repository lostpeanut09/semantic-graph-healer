import { describe, expect, it } from 'vitest';
import { DEFAULT_CONSTANTS } from '../../../src/core/detection/constants';
import { createDetectionContext } from '../../../src/core/detection/context';
import { branchingViolations } from '../../../src/core/detection/detectors/branchingViolations';
import { createGraphView } from '../../../src/core/detection/graphView';
import { findingId } from '../../../src/core/detection/id';
import type { DetectionOptions, Finding } from '../../../src/core/detection/types';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import { buildScenario, type DetectionScenario, type ScenarioName } from '../../fixtures/detectionScenarios';

/**
 * branchingViolations.test.ts - DET-09: a note with more than one resolved
 * unique note target under the same next/prev key, suppressed per key by the
 * allow options.
 */

type SiblingKey = 'next' | 'prev';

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

/** A resolved frontmatter sibling edge. */
function hierarchy(source: string, target: string, key: SiblingKey): TypedEdge {
	return edge(source, target, { provenance: 'frontmatter', provenanceKey: key });
}

/** Indexes edges into a fresh AnalysisState, registering every endpoint as a note. */
function stateWith(edges: readonly TypedEdge[]): AnalysisState {
	const bySource = new Map<string, TypedEdge[]>();
	const register = (path: string): void => {
		if (!bySource.has(path)) bySource.set(path, []);
	};
	for (const record of edges) {
		register(record.source);
		// Notes are markdown files; an attachment target stays a non-note on purpose.
		if (record.target !== null && record.target.endsWith('.md')) register(record.target);
		bySource.get(record.source)?.push(record);
	}
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...bySource].map(([path, list]) => ({ path, edges: list })),
		deletes: [],
	});
	return state;
}

/** Runs the branching detector over a raw edge list. */
function detect(edges: readonly TypedEdge[], options: DetectionOptions = {}): readonly Finding[] {
	return branchingViolations.detect(
		createDetectionContext({ graph: createGraphView(stateWith(edges)), options, now: 1 }),
	);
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
	return branchingViolations.detect(
		createDetectionContext({ graph: createGraphView(stateFromScenario(buildScenario(name))), now: 1 }),
	);
}

/** The discriminated key of every finding, in output order. */
function keysOf(findings: readonly Finding[]): unknown[] {
	return findings.map((finding) => finding.suggestion.payload['key']);
}

describe('DET-09 branching violation detector', () => {
	it('reports two next targets with the full sorted target list', () => {
		const findings = detect([hierarchy('a.md', 'c.md', 'next'), hierarchy('a.md', 'b.md', 'next')]);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.kind).toBe('branching-violation');
		expect(finding?.id).toBe(findingId('branching-violation', 'next', ['a.md', 'b.md', 'c.md']));
		expect(finding?.confidence).toBe(DEFAULT_CONSTANTS.confidences['branching-violation']);
		expect(finding?.notes).toEqual(['a.md', 'b.md', 'c.md']);
		expect(finding?.explanation).toBe('Note a.md has 2 targets under the next key.');
		expect(finding?.suggestion).toEqual({
			kind: 'choose-branch',
			payload: { note: 'a.md', key: 'next', targets: ['b.md', 'c.md'] },
		});
	});

	it('reports nothing for a single next target', () => {
		expect(detect([hierarchy('a.md', 'b.md', 'next')])).toEqual([]);
	});

	it('discriminates prev branching the same way', () => {
		const [finding] = detect([hierarchy('a.md', 'c.md', 'prev'), hierarchy('a.md', 'b.md', 'prev')]);
		expect(finding?.id).toBe(findingId('branching-violation', 'prev', ['a.md', 'b.md', 'c.md']));
		expect(finding?.notes).toEqual(['a.md', 'b.md', 'c.md']);
		expect(finding?.suggestion.payload).toEqual({
			note: 'a.md',
			key: 'prev',
			targets: ['b.md', 'c.md'],
		});
	});

	it('suppresses one key per allow option, never globally', () => {
		const edges = [
			hierarchy('a.md', 'b.md', 'next'),
			hierarchy('a.md', 'c.md', 'next'),
			hierarchy('a.md', 'd.md', 'prev'),
			hierarchy('a.md', 'e.md', 'prev'),
		];
		expect(keysOf(detect(edges))).toEqual(['next', 'prev']);
		expect(keysOf(detect(edges, { allowNextBranching: true }))).toEqual(['prev']);
		expect(keysOf(detect(edges, { allowPrevBranching: true }))).toEqual(['next']);
		expect(detect(edges, { allowNextBranching: true, allowPrevBranching: true })).toEqual([]);
	});

	it('counts duplicate edges to one target once', () => {
		const findings = detect([
			hierarchy('a.md', 'b.md', 'next'),
			hierarchy('a.md', 'b.md', 'next'),
			hierarchy('a.md', 'c.md', 'next'),
		]);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.suggestion.payload).toEqual({
			note: 'a.md',
			key: 'next',
			targets: ['b.md', 'c.md'],
		});
	});

	it('ignores attachments, unresolved links and self links', () => {
		expect(
			detect([
				edge('a.md', 'image.png', { provenance: 'frontmatter', provenanceKey: 'next' }),
				edge('a.md', null, { provenance: 'frontmatter', provenanceKey: 'next' }),
				hierarchy('a.md', 'a.md', 'next'),
			]),
		).toEqual([]);
	});

	it('sorts findings by source then key', () => {
		const findings = detect([
			hierarchy('b.md', 'e.md', 'next'),
			hierarchy('b.md', 'd.md', 'next'),
			hierarchy('a.md', 'c.md', 'prev'),
			hierarchy('a.md', 'b.md', 'prev'),
			hierarchy('a.md', 'z.md', 'next'),
			hierarchy('a.md', 'y.md', 'next'),
		]);
		expect(findings.map((finding) => [finding.notes[0] ?? '', keysOf([finding])[0]])).toEqual([
			['a.md', 'next'],
			['a.md', 'prev'],
			['b.md', 'next'],
		]);
	});

	it('produces the same finding ids regardless of insertion order', () => {
		const edges = [
			hierarchy('a.md', 'b.md', 'next'),
			hierarchy('a.md', 'c.md', 'next'),
			hierarchy('b.md', 'a.md', 'prev'),
			hierarchy('b.md', 'd.md', 'prev'),
		];
		const forward = detect(edges).map((finding) => finding.id);
		const backward = detect([...edges].reverse()).map((finding) => finding.id);
		expect(forward).toHaveLength(2);
		expect(backward).toEqual(forward);
	});

	it('matches the mock-vault scenarios', () => {
		expect(detectScenario('branching-next').map((finding) => finding.kind)).toEqual([
			'branching-violation',
		]);
		expect(detectScenario('branching-single')).toEqual([]);
	});
});
