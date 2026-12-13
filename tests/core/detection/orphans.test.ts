import { describe, expect, it } from 'vitest';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import { createDetectionContext } from '../../../src/core/detection/context';
import { orphans } from '../../../src/core/detection/detectors/orphans';
import { createGraphView } from '../../../src/core/detection/graphView';
import { findingId } from '../../../src/core/detection/id';
import { runDetectors } from '../../../src/core/detection/registry';
import type { DetectionOptions, Detector, Finding } from '../../../src/core/detection/types';
import { buildScenario, type DetectionScenario } from '../../fixtures/detectionScenarios';

/**
 * orphans.test.ts - DET-01 end-to-end: an AnalysisState becomes a GraphView, a
 * DetectionContext and deterministic orphan findings; the shared contracts
 * (GraphView filtering, finding ids, registry isolation) are exercised here too.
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

/** Runs the orphan detector over a state with optional detection options. */
function detectOrphans(state: AnalysisState, options: DetectionOptions = {}): readonly Finding[] {
	return orphans.detect(createDetectionContext({ graph: createGraphView(state), options, now: 1 }));
}

/** The flagged note paths, sorted for stable comparison. */
function flaggedPaths(findings: readonly Finding[]): string[] {
	return findings.map((finding) => finding.notes[0] ?? '').sort();
}

describe('DET-01 orphan detector', () => {
	it('flags a note with no edges at all', () => {
		expect(flaggedPaths(detectOrphans(stateFromScenario(buildScenario('orphan-positive'))))).toEqual([
			'lonely.md',
		]);
	});

	it('does not flag notes joined by one resolved link', () => {
		expect(detectOrphans(stateFromScenario(buildScenario('orphan-negative')))).toEqual([]);
	});

	it('still flags a note whose only link targets an attachment', () => {
		const state = stateWith([['a.md', [edge('a.md', 'image.png')]]]);
		expect(flaggedPaths(detectOrphans(state))).toEqual(['a.md']);
	});

	it('still flags a note whose only link is a self-link', () => {
		expect(flaggedPaths(detectOrphans(stateWith([['a.md', [edge('a.md', 'a.md')]]])))).toEqual(['a.md']);
	});

	it('still flags a note whose only links are unresolved', () => {
		expect(flaggedPaths(detectOrphans(stateWith([['a.md', [edge('a.md', null)]]])))).toEqual(['a.md']);
	});

	it('flags a note linked only by a body edge when the hierarchy filter is active', () => {
		const state = stateWith([
			['a.md', [edge('a.md', 'b.md')]],
			['b.md', []],
		]);
		expect(flaggedPaths(detectOrphans(state, { orphanEdgeFilter: 'hierarchy' }))).toEqual(['a.md', 'b.md']);
		expect(detectOrphans(state)).toEqual([]);
	});

	it('keeps hierarchy-linked notes connected under the hierarchy filter', () => {
		const state = stateWith([
			['a.md', [edge('a.md', 'b.md', { provenance: 'frontmatter', provenanceKey: 'up' })]],
			['b.md', []],
		]);
		expect(detectOrphans(state, { orphanEdgeFilter: 'hierarchy' })).toEqual([]);
	});

	it('produces the same finding ids regardless of insertion order', () => {
		const entries: (readonly [string, readonly TypedEdge[]])[] = [
			['x.md', [edge('x.md', 'y.md'), edge('x.md', 'z.md')]],
			['y.md', [edge('y.md', 'z.md')]],
			['z.md', []],
			['lonely1.md', []],
			['lonely2.md', []],
		];
		const shuffled: (readonly [string, readonly TypedEdge[]])[] = [
			['lonely2.md', []],
			['z.md', []],
			['y.md', [edge('y.md', 'z.md')]],
			['lonely1.md', []],
			['x.md', [edge('x.md', 'z.md'), edge('x.md', 'y.md')]],
		];
		const first = detectOrphans(stateWith(entries)).map((finding) => finding.id);
		const second = detectOrphans(stateWith(shuffled)).map((finding) => finding.id);
		expect(first).toHaveLength(2);
		expect(first).toEqual(second);
	});
});

describe('finding ids', () => {
	it('hashes the sorted note list and includes the detector and discriminator', () => {
		expect(findingId('orphan', '', ['b.md', 'a.md'])).toBe(findingId('orphan', '', ['a.md', 'b.md']));
		expect(findingId('orphan', '', ['a.md', 'b.md'])).not.toBe(
			findingId('broken-link', '', ['a.md', 'b.md']),
		);
		expect(findingId('orphan', '', ['a.md', 'b.md'])).not.toBe(
			findingId('orphan', 'linktext', ['a.md', 'b.md']),
		);
	});
});

describe('GraphView contract', () => {
	it('never exposes attachment targets or self-links from out()/in()', () => {
		const state = stateWith([
			['a.md', [edge('a.md', 'image.png'), edge('a.md', 'a.md'), edge('a.md', 'b.md')]],
			['b.md', []],
		]);
		const view = createGraphView(state);
		expect(view.out('a.md')).toEqual(['b.md']);
		expect(view.in('a.md')).toEqual([]);
		expect(view.in('b.md')).toEqual(['a.md']);
		expect(view.logicalEdgeCount).toBe(1);
		expect(view.stats).toEqual({ nodes: 2, edges: 3, unresolved: 0 });
	});
});

describe('registry failure isolation', () => {
	it('turns a throwing detector into a detectorErrors row while other findings survive', () => {
		const throwing: Detector = {
			id: 'cycle',
			detect() {
				throw new Error('boom');
			},
		};
		const context = createDetectionContext({
			graph: createGraphView(stateWith([['lonely.md', []]])),
			now: 1,
		});
		const result = runDetectors(context, [throwing, orphans]);
		expect(result.detectorErrors).toEqual([{ detector: 'cycle', message: 'boom' }]);
		expect(result.findings.map((finding) => finding.kind)).toEqual(['orphan']);
	});
});
