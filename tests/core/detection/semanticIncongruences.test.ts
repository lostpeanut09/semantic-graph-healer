import { describe, expect, it } from 'vitest';
import { createDetectionContext } from '../../../src/core/detection/context';
import { mapBreadcrumbsEdges } from '../../../src/integrations/breadcrumbs';
import {
	INCONGRUENCE_RULES,
	R1_MULTI_VALUE,
	R2_UP_POINTS_DEEPER,
	R3_MOC_WITHOUT_CHILDREN,
	R4_CONTRADICTORY_RELATION,
	runIncongruenceRules,
	semanticIncongruences,
} from '../../../src/core/detection/detectors/semanticIncongruences';
import { createGraphView } from '../../../src/core/detection/graphView';
import { findingId } from '../../../src/core/detection/id';
import type { DetectionContext, Finding } from '../../../src/core/detection/types';
import type { TypedEdge } from '../../../src/model/graph';
import type { NoteFacts } from '../../../src/model/noteFacts';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import { buildScenario, type ScenarioName } from '../../fixtures/detectionScenarios';

/**
 * semanticIncongruences.test.ts - DET-10: four independent rules with their own
 * confidences and payloads, the allow-list exemption, the secret guard, and
 * rule-level disabling.
 */

type HierarchyKey = 'up' | 'down' | 'parent' | 'child' | 'next' | 'prev';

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

/** A resolved frontmatter hierarchy edge. */
function hierarchy(source: string, target: string, key: HierarchyKey): TypedEdge {
	return edge(source, target, { provenance: 'frontmatter', provenanceKey: key });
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

/** Indexes edge endpoints and every fact path into a fresh AnalysisState. */
function stateWith(edges: readonly TypedEdge[], paths: readonly string[] = []): AnalysisState {
	const bySource = new Map<string, TypedEdge[]>();
	const register = (path: string): void => {
		if (!bySource.has(path)) bySource.set(path, []);
	};
	for (const record of edges) {
		register(record.source);
		if (record.target !== null) register(record.target);
		bySource.get(record.source)?.push(record);
	}
	for (const path of paths) register(path);
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...bySource].map(([path, list]) => ({ path, edges: list })),
		deletes: [],
	});
	return state;
}

/** Builds the context for one edge list plus facts. */
function contextOf(
	edges: readonly TypedEdge[],
	noteFacts: readonly NoteFacts[],
): DetectionContext {
	return createDetectionContext({
		graph: createGraphView(stateWith(edges, noteFacts.map((entry) => entry.path))),
		notes: new Map(noteFacts.map((entry) => [entry.path, entry])),
		now: 1,
	});
}

/** Runs the whole incongruence detector. */
function detect(edges: readonly TypedEdge[], noteFacts: readonly NoteFacts[]): readonly Finding[] {
	return semanticIncongruences.detect(contextOf(edges, noteFacts));
}

/** Runs the detector over one named mock-vault scenario. */
function detectScenario(name: ScenarioName): readonly Finding[] {
	const scenario = buildScenario(name);
	const state = stateWith([...scenario.edges.values()].flat(), [...scenario.facts.keys()]);
	return semanticIncongruences.detect(
		createDetectionContext({
			graph: createGraphView(state),
			notes: new Map<string, NoteFacts>(scenario.facts),
			now: 1,
		}),
	);
}

describe('DET-10 R1 multi-value frontmatter', () => {
	it('flags a non-allow-listed multi-value key with its sanitized values', () => {
		const findings = detect(
			[],
			[
				facts('a.md', {
					frontmatter: {
						multiValueKeys: [{ key: 'authors', values: ['ada', 'grace'] }],
						scalars: {},
					},
				}),
			],
		);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.id).toBe(findingId('semantic-incongruence', 'R1:authors', ['a.md']));
		expect(finding?.confidence).toBe(R1_MULTI_VALUE.confidence);
		expect(finding?.suggestion).toEqual({
			kind: 'resolve-conflict',
			payload: { note: 'a.md', key: 'authors', values: ['ada', 'grace'] },
		});
	});

	it('never flags the allow-listed list keys', () => {
		const findings = detect(
			[],
			[
				facts('a.md', {
					frontmatter: {
						multiValueKeys: [
							{ key: 'aliases', values: ['x'] },
							{ key: 'tags', values: ['y'] },
							{ key: 'cssclasses', values: ['z'] },
						],
						scalars: {},
					},
				}),
			],
		);
		expect(findings).toEqual([]);
	});

	it('redacts a secret-shaped multi-value key', () => {
		const secret = 'sk-live-1234567890';
		const findings = detect(
			[],
			[
				facts('a.md', {
					frontmatter: { multiValueKeys: [{ key: 'apiKey', values: [secret] }], scalars: {} },
				}),
			],
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.suggestion.payload).toEqual({
			note: 'a.md',
			key: 'apiKey',
			values: ['[redacted]'],
		});
		expect(JSON.stringify(findings)).not.toContain(secret);
	});
});

describe('DET-10 R2 up-points-deeper', () => {
	it('swaps an up link that points at a deeper note', () => {
		const findings = detect(
			[hierarchy('areas/x.md', 'areas/sub/deep/y.md', 'up')],
			[facts('areas/x.md'), facts('areas/sub/deep/y.md')],
		);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.id).toBe(
			findingId('semantic-incongruence', 'R2:up', ['areas/x.md', 'areas/sub/deep/y.md']),
		);
		expect(finding?.confidence).toBe(R2_UP_POINTS_DEEPER.confidence);
		expect(finding?.suggestion).toEqual({
			kind: 'swap-direction',
			payload: { from: 'areas/x.md', to: 'areas/sub/deep/y.md', key: 'up' },
		});
	});

	it('treats the parent key the same way', () => {
		const [finding] = detect(
			[hierarchy('areas/x.md', 'areas/sub/y.md', 'parent')],
			[facts('areas/x.md'), facts('areas/sub/y.md')],
		);
		expect(finding?.suggestion.payload).toEqual({
			from: 'areas/x.md',
			to: 'areas/sub/y.md',
			key: 'parent',
		});
	});

	it('accepts the normal up link to a shallower parent and ignores down links', () => {
		expect(
			detect(
				[hierarchy('areas/sub/x.md', 'areas/y.md', 'up')],
				[facts('areas/sub/x.md'), facts('areas/y.md')],
			),
		).toEqual([]);
		expect(
			detect(
				[hierarchy('areas/x.md', 'areas/sub/y.md', 'down')],
				[facts('areas/x.md'), facts('areas/sub/y.md')],
			),
		).toEqual([]);
	});
});

describe('DET-10 R3 MOC without children', () => {
	it('asks a childless MOC to add children', () => {
		const findings = detect([], [facts('MOC.md')]);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.confidence).toBe(R3_MOC_WITHOUT_CHILDREN.confidence);
		expect(findings[0]?.suggestion).toEqual({
			kind: 'add-children',
			payload: { moc: 'MOC.md' },
		});
	});

	it('does not flag a MOC that has children', () => {
		expect(detect([edge('MOC.md', 'child.md')], [facts('MOC.md'), facts('child.md')])).toEqual([]);
	});
});

describe('DET-10 R4 contradictory relation', () => {
	it('resolves a target linked under both up and down', () => {
		const findings = detect(
			[hierarchy('a.md', 'b.md', 'up'), hierarchy('a.md', 'b.md', 'down')],
			[facts('a.md'), facts('b.md')],
		);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.confidence).toBe(R4_CONTRADICTORY_RELATION.confidence);
		expect(finding?.suggestion).toEqual({
			kind: 'resolve-conflict',
			payload: { note: 'a.md', target: 'b.md', keys: ['down', 'up'] },
		});
	});

	it('leaves a single-direction link alone', () => {
		expect(
			detect([hierarchy('a.md', 'b.md', 'up')], [facts('a.md'), facts('b.md')]),
		).toEqual([]);
	});
});

describe('DET-10 rule registry', () => {
	it('registers exactly the four rules in order', () => {
		expect(INCONGRUENCE_RULES.map((rule) => rule.id)).toEqual(['R1', 'R2', 'R3', 'R4']);
	});

	it('removes exactly one rule\u2019s findings when it is disabled', () => {
		const context = contextOf(
			[hierarchy('a/b/x.md', 'c/d/e/y.md', 'up')],
			[
				facts('a/b/x.md', {
					frontmatter: { multiValueKeys: [{ key: 'related', values: ['p'] }], scalars: {} },
				}),
				facts('c/d/e/y.md'),
			],
		);
		const all = runIncongruenceRules(context);
		const withoutR1 = runIncongruenceRules(
			context,
			INCONGRUENCE_RULES.filter((rule) => rule.id !== 'R1'),
		);
		expect(all).toHaveLength(2);
		const removed = all.filter((finding) => !withoutR1.some((kept) => kept.id === finding.id));
		expect(removed.map((finding) => finding.id)).toEqual([
			findingId('semantic-incongruence', 'R1:related', ['a/b/x.md']),
		]);
	});

	it('sorts by kind and id and dedupes repeated edges', () => {
		const findings = detect(
			[hierarchy('a/b/x.md', 'c/d/e/y.md', 'up'), hierarchy('a/b/x.md', 'c/d/e/y.md', 'up')],
			[
				facts('a/b/x.md', {
					frontmatter: { multiValueKeys: [{ key: 'related', values: ['p'] }], scalars: {} },
				}),
				facts('c/d/e/y.md'),
			],
		);
		expect(findings).toHaveLength(2);
		const ids = findings.map((finding) => finding.id);
		expect(ids).toEqual([...ids].sort());
	});

	it('matches the mock-vault scenarios', () => {
		expect(detectScenario('incongruence-multi-value').map((finding) => finding.kind)).toEqual([
			'semantic-incongruence',
		]);
		expect(detectScenario('incongruence-clean')).toEqual([]);
	});
});

describe('DET-10 integration-provenance edges', () => {
	/** An adapter-shaped integration edge with a canonical or raw direction label. */
	function integration(source: string, target: string, key: string): TypedEdge {
		return edge(source, target, { provenance: 'integration', provenanceKey: key });
	}

	it('feeds R2 from a canonical up/parent integration edge pointing deeper', () => {
		for (const key of ['up', 'parent']) {
			const findings = detect(
				[integration('areas/x.md', 'areas/sub/deep/y.md', key)],
				[facts('areas/x.md'), facts('areas/sub/deep/y.md')],
			);
			expect(findings).toHaveLength(1);
			const [finding] = findings;
			expect(finding?.id).toBe(
				findingId('semantic-incongruence', `R2:${key}`, ['areas/x.md', 'areas/sub/deep/y.md']),
			);
			expect(finding?.suggestion).toEqual({
				kind: 'swap-direction',
				payload: { from: 'areas/x.md', to: 'areas/sub/deep/y.md', key },
			});
		}
	});

	it('feeds R4 from an integration up + down pair on the same target', () => {
		// Route through the real Breadcrumbs mapping + merge: the pair must survive
		// as two edges instead of collapsing to one direction.
		const edges = mapBreadcrumbsEdges([
			{ edgeType: 'up', sourcePath: 'a.md', targetPath: 'b.md', explicit: false, round: 1 },
			{ edgeType: 'down', sourcePath: 'a.md', targetPath: 'b.md', explicit: false, round: 1 },
		]);
		expect(edges.map((entry) => entry.provenanceKey)).toEqual(['up', 'down']);
		const findings = detect(edges, [facts('a.md'), facts('b.md')]);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.suggestion).toEqual({
			kind: 'resolve-conflict',
			payload: { note: 'a.md', target: 'b.md', keys: ['down', 'up'] },
		});
	});

	it('keeps an unmapped raw custom label inert: neither R2 nor R4 fires', () => {
		expect(
			detect(
				[integration('areas/x.md', 'areas/sub/deep/y.md', 'custom-direction')],
				[facts('areas/x.md'), facts('areas/sub/deep/y.md')],
			),
		).toEqual([]);
		expect(
			detect(
				[integration('a.md', 'b.md', 'custom-direction'), integration('a.md', 'b.md', 'down')],
				[facts('a.md'), facts('b.md')],
			),
		).toEqual([]);
	});
});
