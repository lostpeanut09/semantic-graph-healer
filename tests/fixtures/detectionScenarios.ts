/**
 * Named mock-vault defect scenarios for the detection engine (pure data, no `obsidian` import).
 *
 * One positive and one negative scenario per detector id, each carrying `TypedEdge` records
 * exactly as the metadata adapter produces them. `NoteFactsLike` is a structural stand-in for
 * the real `NoteFacts` type: plan 05-07 introduces that type and keeps this shape compatible.
 */
import type { TypedEdge } from '../../src/model/graph';

/**
 * Minimal structural form of the note facts detectors read (path, tags, frontmatter, mtime).
 * The real `NoteFacts` type does not exist yet; 05-07 makes it compatible with this shape.
 */
export interface NoteFactsLike {
	readonly path: string;
	readonly name: string;
	readonly folder: string;
	readonly tags: readonly string[];
	readonly headings: readonly string[];
	readonly frontmatter: {
		readonly multiValueKeys: readonly { readonly key: string; readonly values: readonly string[] }[];
		readonly scalars: Readonly<Record<string, string>>;
	};
	readonly mtime: number;
}

/** A built scenario: the mock vault's edges and facts plus the finding kinds it must produce. */
export interface DetectionScenario {
	readonly name: ScenarioName;
	readonly edges: ReadonlyMap<string, readonly TypedEdge[]>;
	readonly facts: ReadonlyMap<string, NoteFactsLike>;
	readonly expectedKinds: readonly string[];
}

/** Closed scenario vocabulary: a positive and a negative case for every detector id. */
export const SCENARIO_NAMES = [
	'orphan-positive',
	'orphan-negative',
	'broken-link-grouped',
	'broken-link-external-only',
	'gap-bypass',
	'gap-plain-chain',
	'reciprocal-missing',
	'reciprocal-present',
	'cycle-two',
	'cycle-none',
	'black-hole',
	'black-hole-with-outlink',
	'moc-saturated',
	'moc-unsaturated',
	'taxonomic-skip',
	'taxonomic-adjacent',
	'branching-next',
	'branching-single',
	'incongruence-multi-value',
	'incongruence-clean',
	'bridge-note-positive',
	'bridge-note-negative',
	'isolated-cluster',
	'single-body',
	'deviation-scattered',
	'deviation-consolidated',
] as const;

/** The name of one scenario in {@link SCENARIOS}. */
export type ScenarioName = (typeof SCENARIO_NAMES)[number];

/** One raw scenario definition before the maps are built. */
interface ScenarioSpec {
	readonly edges: readonly TypedEdge[];
	readonly facts?: readonly NoteFactsLike[];
	readonly expectedKinds: readonly string[];
}

/** A resolved body edge with the adapter's defaults; `extra` overrides any field. */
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

/** A frontmatter hierarchy edge (`up`/`down`/`parent`/`child`/`next`/`prev`). */
function hierarchy(
	source: string,
	target: string,
	key: 'up' | 'down' | 'parent' | 'child' | 'next' | 'prev',
): TypedEdge {
	return edge(source, target, { provenance: 'frontmatter', provenanceKey: key });
}

/** One note's facts with every field defaulted from its path. */
function noteFacts(path: string, extra: Partial<NoteFactsLike> = {}): NoteFactsLike {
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

/** Ten inbound sources: enough for the black-hole in-degree threshold (10). */
const HUB_SOURCES = Array.from({ length: 10 }, (_, i) => `src${String(i + 1).padStart(2, '0')}.md`);

/** Twenty-six children: one over the MOC saturation threshold (25). */
const MOC_CHILDREN = Array.from({ length: 26 }, (_, i) => `child${String(i + 1).padStart(2, '0')}.md`);

/** Every scenario, keyed by name; the Record type makes a missing detector case a type error. */
const SCENARIOS: Record<ScenarioName, ScenarioSpec> = {
	'orphan-positive': {
		edges: [],
		facts: [noteFacts('lonely.md')],
		expectedKinds: ['orphan'],
	},
	'orphan-negative': {
		edges: [edge('hub.md', 'leaf.md')],
		expectedKinds: [],
	},
	'broken-link-grouped': {
		// Two occurrences of the same (source, linktext) pair are one grouped finding.
		edges: [
			edge('a.md', null, { linktext: 'missing-note' }),
			edge('a.md', null, { linktext: 'missing-note' }),
		],
		expectedKinds: ['broken-link'],
	},
	'broken-link-external-only': {
		edges: [edge('a.md', null, { linktext: 'https://example.com', unresolvedKind: 'external' })],
		expectedKinds: [],
	},
	'gap-bypass': {
		// The direct A->C edge bypasses the logical middle note B.
		edges: [edge('a.md', 'c.md'), edge('a.md', 'b.md'), edge('b.md', 'c.md')],
		expectedKinds: ['structural-gap'],
	},
	'gap-plain-chain': {
		edges: [edge('a.md', 'b.md'), edge('b.md', 'c.md')],
		expectedKinds: [],
	},
	'reciprocal-missing': {
		edges: [hierarchy('a.md', 'b.md', 'up')],
		expectedKinds: ['missing-reciprocal'],
	},
	'reciprocal-present': {
		edges: [hierarchy('a.md', 'b.md', 'up'), hierarchy('b.md', 'a.md', 'down')],
		expectedKinds: [],
	},
	'cycle-two': {
		edges: [edge('a.md', 'b.md'), edge('b.md', 'a.md')],
		expectedKinds: ['cycle'],
	},
	'cycle-none': {
		edges: [edge('a.md', 'b.md'), edge('b.md', 'c.md')],
		expectedKinds: [],
	},
	'black-hole': {
		edges: HUB_SOURCES.map((source) => edge(source, 'hub.md')),
		expectedKinds: ['black-hole'],
	},
	'black-hole-with-outlink': {
		// The same hub plus one outgoing edge: no longer a sink.
		edges: [...HUB_SOURCES.map((source) => edge(source, 'hub.md')), edge('hub.md', 'exit.md')],
		expectedKinds: [],
	},
	'moc-saturated': {
		edges: MOC_CHILDREN.map((child) => edge('MOC.md', child)),
		expectedKinds: ['moc-saturation'],
	},
	'moc-unsaturated': {
		edges: [edge('MOC.md', 'one.md'), edge('MOC.md', 'two.md')],
		expectedKinds: [],
	},
	'taxonomic-skip': {
		// Folder level 0 -> 2: a jump of two levels along an `up` edge.
		edges: [hierarchy('top.md', 'deep/sub/note.md', 'up')],
		expectedKinds: ['taxonomic-skip'],
	},
	'taxonomic-adjacent': {
		// Folder level 0 -> 1: adjacent, not a skip.
		edges: [hierarchy('top.md', 'mid/note.md', 'up')],
		expectedKinds: [],
	},
	'branching-next': {
		// Two `next` targets from one note, each with its `prev` back-edge so only branching fires.
		edges: [
			hierarchy('a.md', 'b.md', 'next'),
			hierarchy('a.md', 'c.md', 'next'),
			hierarchy('b.md', 'a.md', 'prev'),
			hierarchy('c.md', 'a.md', 'prev'),
		],
		expectedKinds: ['branching-violation'],
	},
	'branching-single': {
		edges: [hierarchy('a.md', 'b.md', 'next'), hierarchy('b.md', 'a.md', 'prev')],
		expectedKinds: [],
	},
	'incongruence-multi-value': {
		edges: [],
		facts: [
			noteFacts('a.md', {
				frontmatter: {
					multiValueKeys: [{ key: 'related', values: ['x', 'y'] }],
					scalars: {},
				},
			}),
		],
		expectedKinds: ['semantic-incongruence'],
	},
	'incongruence-clean': {
		// `aliases` is allow-listed: a multi-value key that is not an incongruence.
		edges: [],
		facts: [
			noteFacts('a.md', {
				frontmatter: {
					multiValueKeys: [{ key: 'aliases', values: ['x', 'y'] }],
					scalars: {},
				},
			}),
		],
		expectedKinds: [],
	},
	'bridge-note-positive': {
		// b is the articulation point of the a-b-c chain.
		edges: [edge('a.md', 'b.md'), edge('b.md', 'c.md')],
		expectedKinds: ['bridge-note'],
	},
	'bridge-note-negative': {
		// A 2-connected undirected square with an acyclic orientation: no articulation point.
		edges: [edge('a.md', 'b.md'), edge('a.md', 'd.md'), edge('c.md', 'b.md'), edge('c.md', 'd.md')],
		expectedKinds: [],
	},
	'isolated-cluster': {
		// A 4-note main body plus a separate 2-note component.
		edges: [
			edge('m1.md', 'm2.md'),
			edge('m2.md', 'm3.md'),
			edge('m3.md', 'm4.md'),
			edge('x.md', 'y.md'),
		],
		expectedKinds: ['isolated-cluster'],
	},
	'single-body': {
		edges: [edge('a.md', 'b.md'), edge('b.md', 'c.md'), edge('c.md', 'd.md')],
		expectedKinds: [],
	},
	'deviation-scattered': {
		// One connected community whose notes live in three different folders: dominant share 1/3.
		edges: [edge('a.md', 'b.md'), edge('b.md', 'c.md')],
		facts: [noteFacts('a.md', { folder: 'x' }), noteFacts('b.md', { folder: 'y' }), noteFacts('c.md', { folder: 'z' })],
		expectedKinds: ['structural-deviation'],
	},
	'deviation-consolidated': {
		// The same community, all in one folder: dominant share 1.0.
		edges: [edge('a.md', 'b.md'), edge('b.md', 'c.md')],
		facts: [noteFacts('a.md', { folder: 'topic' }), noteFacts('b.md', { folder: 'topic' }), noteFacts('c.md', { folder: 'topic' })],
		expectedKinds: [],
	},
};

/** Build one scenario: edges bucketed by source, facts for every node plus the explicit ones. */
export function buildScenario(name: ScenarioName): DetectionScenario {
	const spec = SCENARIOS[name];
	const edges = new Map<string, readonly TypedEdge[]>();
	const facts = new Map<string, NoteFactsLike>();
	for (const record of spec.edges) {
		const bucket = edges.get(record.source) ?? [];
		edges.set(record.source, [...bucket, record]);
		if (!facts.has(record.source)) facts.set(record.source, noteFacts(record.source));
		if (record.target !== null && !facts.has(record.target)) {
			facts.set(record.target, noteFacts(record.target));
		}
	}
	for (const fact of spec.facts ?? []) {
		facts.set(fact.path, fact);
	}
	return { name, edges, facts, expectedKinds: spec.expectedKinds };
}
