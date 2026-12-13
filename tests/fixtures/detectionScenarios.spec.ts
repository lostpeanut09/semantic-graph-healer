import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildScenario, SCENARIO_NAMES, type ScenarioName } from './detectionScenarios';

interface CanvasNode {
	id: string;
}
interface CanvasEdge {
	fromNode: string;
	toNode: string;
}
interface CanvasDoc {
	nodes?: CanvasNode[];
	edges?: CanvasEdge[];
}

function readCanvas(name: string): string {
	return readFileSync(`tests/fixtures/canvas/${name}`, 'utf8');
}

function parseCanvas(name: string): CanvasDoc {
	return JSON.parse(readCanvas(name)) as CanvasDoc;
}

/** Every detector id this phase plans, so a scenario cannot claim a kind that does not exist. */
const DETECTOR_IDS: readonly string[] = [
	'orphan',
	'broken-link',
	'structural-gap',
	'missing-reciprocal',
	'cycle',
	'black-hole',
	'moc-saturation',
	'taxonomic-skip',
	'branching-violation',
	'semantic-incongruence',
	'bridge-note',
	'isolated-cluster',
	'structural-deviation',
];

/** Positive scenario -> its negative counterpart (the plan's "positive + negative per detector"). */
const POSITIVE_NEGATIVE_PAIRS: Record<string, ScenarioName> = {
	'orphan-positive': 'orphan-negative',
	'broken-link-grouped': 'broken-link-external-only',
	'gap-bypass': 'gap-plain-chain',
	'reciprocal-missing': 'reciprocal-present',
	'cycle-two': 'cycle-none',
	'black-hole': 'black-hole-with-outlink',
	'moc-saturated': 'moc-unsaturated',
	'taxonomic-skip': 'taxonomic-adjacent',
	'branching-next': 'branching-single',
	'incongruence-multi-value': 'incongruence-clean',
	'bridge-note-positive': 'bridge-note-negative',
	'isolated-cluster': 'single-body',
	'deviation-scattered': 'deviation-consolidated',
};

describe('detection scenario vocabulary', () => {
	it('lists at least 26 closed scenario names without duplicates', () => {
		expect(SCENARIO_NAMES.length).toBeGreaterThanOrEqual(26);
		expect(new Set(SCENARIO_NAMES).size).toBe(SCENARIO_NAMES.length);
	});

	it('builds every scenario with edges bucketed by source and facts for every node', () => {
		for (const name of SCENARIO_NAMES) {
			const scenario = buildScenario(name);
			expect(scenario.name).toBe(name);
			// A scenario is never empty: it carries edges or explicit facts.
			expect(scenario.edges.size + scenario.facts.size).toBeGreaterThan(0);
			for (const [source, records] of scenario.edges) {
				expect(records.length).toBeGreaterThan(0);
				for (const record of records) {
					expect(record.source).toBe(source);
					// The adapter invariant: resolved exactly when the target exists.
					expect(record.resolved).toBe(record.target !== null);
					if (record.target === null) {
						expect(record.unresolvedKind).toBeDefined();
					} else {
						expect(scenario.facts.has(record.target)).toBe(true);
					}
				}
			}
			for (const kind of scenario.expectedKinds) {
				expect(DETECTOR_IDS).toContain(kind);
			}
		}
	});

	it('pairs every positive scenario with an empty negative, covering the whole vocabulary', () => {
		const positiveNames = Object.keys(POSITIVE_NEGATIVE_PAIRS) as ScenarioName[];
		const negativeNames = Object.values(POSITIVE_NEGATIVE_PAIRS);
		// Every scenario plays exactly one role: no orphaned name, no duplicate pairing.
		expect(new Set([...positiveNames, ...negativeNames]).size).toBe(SCENARIO_NAMES.length);

		for (const positive of positiveNames) {
			const negative = POSITIVE_NEGATIVE_PAIRS[positive];
			expect(negative).toBeDefined();
			expect(buildScenario(positive).expectedKinds.length).toBeGreaterThan(0);
			expect(buildScenario(negative as ScenarioName).expectedKinds).toEqual([]);
		}
	});

	it('covers every detector id with a positive scenario', () => {
		const positiveKinds = new Set(
			Object.keys(POSITIVE_NEGATIVE_PAIRS).flatMap(
				(name) => buildScenario(name as ScenarioName).expectedKinds,
			),
		);
		expect([...positiveKinds].sort()).toEqual([...DETECTOR_IDS].sort());
	});
});

describe('canvas fixtures', () => {
	it('parses the valid canvas with two nodes and one edge', () => {
		const canvas = parseCanvas('valid.canvas');
		expect(canvas.nodes?.map((node) => node.id)).toEqual(['n1', 'n2']);
		expect(canvas.edges).toHaveLength(1);
		expect(canvas.edges?.[0]?.fromNode).toBe('n1');
		expect(canvas.edges?.[0]?.toNode).toBe('n2');
	});

	it('treats both arrays as optional in the empty canvas', () => {
		const canvas = parseCanvas('empty.canvas');
		expect(canvas.nodes).toBeUndefined();
		expect(canvas.edges).toBeUndefined();
	});

	it('rejects the malformed canvas', () => {
		expect(() => parseCanvas('malformed.canvas')).toThrow(SyntaxError);
	});

	it('records exactly one dangling edge target in the dangling canvas', () => {
		const canvas = parseCanvas('dangling.canvas');
		const known = new Set((canvas.nodes ?? []).map((node) => node.id));
		const dangling = (canvas.edges ?? []).filter(
			(edge) => !known.has(edge.fromNode) || !known.has(edge.toNode),
		);
		expect(dangling).toHaveLength(1);
		expect(dangling[0]?.toNode).toBe('ghost');
	});

	it('makes n1 the black hole: outgoing edges, no incoming edge', () => {
		const canvas = parseCanvas('blackhole.canvas');
		const out = new Map<string, number>();
		const incoming = new Map<string, number>();
		for (const edge of canvas.edges ?? []) {
			out.set(edge.fromNode, (out.get(edge.fromNode) ?? 0) + 1);
			incoming.set(edge.toNode, (incoming.get(edge.toNode) ?? 0) + 1);
		}
		expect(out.get('n1')).toBe(2);
		expect(incoming.get('n1') ?? 0).toBe(0);
		// The two targets only receive: they are sinks, not black holes under the CONTEXT rule.
		expect(out.get('n2') ?? 0).toBe(0);
		expect(out.get('n3') ?? 0).toBe(0);
		expect(incoming.get('n2')).toBe(1);
		expect(incoming.get('n3')).toBe(1);
	});
});

describe('detection scenario module contract', () => {
	it('imports nothing from obsidian and declares its own facts type', () => {
		const source = readFileSync('tests/fixtures/detectionScenarios.ts', 'utf8');
		expect(source).not.toMatch(/from ['"]obsidian['"]/);
		expect(source).toMatch(/export interface NoteFactsLike/);
	});
});
