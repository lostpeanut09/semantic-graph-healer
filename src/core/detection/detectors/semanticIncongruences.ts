/**
 * DET-10 Semantic incongruence: four independently explainable rules over
 * sanitized note facts and hierarchy edges, each owning its confidence and its
 * repair suggestion. The rule registry is the composition seam: disabling a
 * noisy heuristic is filtering the array, never editing the detector.
 *
 * Frontmatter is untrusted (Pitfall 7): R1 reads only sanitized NoteFacts and
 * re-checks the secret-shaped key pattern, because the sanitizer redacts scalar
 * secrets but not list values (T-05-14). No rule mutates the context.
 */
import { compareCodeUnits, findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';
import { isMoc } from './mocSaturation';
import { levelOf } from './taxonomicSkips';

/** The detector id every rule's findings carry. */
const DETECTOR_ID = 'semantic-incongruence';

/** One explainable incongruence heuristic; the registry composes them. */
export interface IncongruenceRule {
	readonly id: string;
	readonly confidence: number;
	evaluate(context: DetectionContext): Finding[];
}

/** Builds a rule object from its three members. */
function defineRule(
	id: string,
	confidence: number,
	evaluate: (context: DetectionContext) => Finding[],
): IncongruenceRule {
	return { id, confidence, evaluate };
}

/** Fixed linear pattern (no nested quantifiers) tested against bounded keys only (Pitfall 8). */
const SECRET_KEY_PATTERN = /api[-_]?key|token|secret|password/i;

/** Up-direction hierarchy keys: both mean "points at my parent". */
const UP_KEYS: ReadonlySet<string> = new Set(['up', 'parent']);

/** The contradictory pair R4 resolves. */
const RELATION_PAIR: ReadonlySet<string> = new Set(['up', 'down']);

/** Suggestion caps, matching the sanitizer's value budget. */
const MAX_VALUES = 20;
const MAX_VALUE_LENGTH = 200;

/** Clips a value list to the 20 x 200 suggestion budget. */
function capValues(values: readonly string[]): string[] {
	return values.slice(0, MAX_VALUES).map((value) => value.slice(0, MAX_VALUE_LENGTH));
}

/**
 * R1 multi-value frontmatter: a list-valued key that is not an allow-listed
 * list key (`aliases`, `tags`, `cssclasses`). A secret-shaped key is reported by
 * name only, with redacted values.
 */
export const R1_MULTI_VALUE: IncongruenceRule = defineRule('R1', 0.4, (context) => {
	const allow = new Set(context.constants.allowMultiValue);
	const findings: Finding[] = [];
	// Iterate the indexed notes, never the raw facts map: a stale facts entry for a
	// deleted path must not surface as a finding (WR-03).
	for (const path of context.graph.sortedNotes) {
		const noteFacts = context.notes.get(path);
		if (noteFacts === undefined) continue;
		const entries = [...noteFacts.frontmatter.multiValueKeys].sort((a, b) =>
			compareCodeUnits(a.key, b.key),
		);
		for (const entry of entries) {
			if (allow.has(entry.key)) continue;
			const secretShaped = SECRET_KEY_PATTERN.test(entry.key);
			const key = entry.key.slice(0, MAX_VALUE_LENGTH);
			const values = secretShaped ? ['[redacted]'] : capValues(entry.values);
			findings.push({
				id: findingId(DETECTOR_ID, `R1:${key}`, [path]),
				kind: DETECTOR_ID,
				confidence: R1_MULTI_VALUE.confidence,
				notes: [path],
				explanation: secretShaped
					? `Note ${path} has a multi-value secret-shaped frontmatter key "${key}"; its values are redacted.`
					: `Note ${path} has a multi-value frontmatter key "${key}" that is not an allow-listed list key.`,
				suggestion: { kind: 'resolve-conflict', payload: { note: path, key, values } },
			});
		}
	}
	return findings;
});

/**
 * R2 up-points-deeper: an `up`/`parent` edge whose target is a deeper folder
 * level than its source - the opposite of what a parent link means. The normal
 * parent link (target shallower) never fires.
 */
export const R2_UP_POINTS_DEEPER: IncongruenceRule = defineRule('R2', 0.5, (context) => {
	const { graph, notes } = context;
	const findings: Finding[] = [];
	for (const source of graph.sortedNotes) {
		const fromFacts = notes.get(source);
		if (fromFacts === undefined) continue;
		const fromLevel = levelOf(fromFacts);
		for (const edge of graph.edgesFrom(source)) {
			const target = edge.target;
			const key = edge.provenanceKey;
			if (target === null || target === source || key === undefined || !UP_KEYS.has(key)) continue;
			const toFacts = notes.get(target);
			if (toFacts === undefined) continue;
			const toLevel = levelOf(toFacts);
			if (toLevel <= fromLevel) continue;
			findings.push({
				id: findingId(DETECTOR_ID, `R2:${key}`, [source, target]),
				kind: DETECTOR_ID,
				confidence: R2_UP_POINTS_DEEPER.confidence,
				notes: [source, target],
				explanation: `Up-direction ${key} link from ${source} (level ${fromLevel}) points at the deeper note ${target} (level ${toLevel}).`,
				suggestion: { kind: 'swap-direction', payload: { from: source, to: target, key } },
			});
		}
	}
	return findings;
});

/**
 * R3 MOC without children: a MOC candidate (the shared name/tag/folder
 * predicate) with no outgoing note links. A note without facts is never
 * guessed into being a MOC.
 */
export const R3_MOC_WITHOUT_CHILDREN: IncongruenceRule = defineRule('R3', 0.6, (context) => {
	const findings: Finding[] = [];
	for (const path of context.graph.sortedNotes) {
		const noteFacts = context.notes.get(path);
		if (noteFacts === undefined || !isMoc(noteFacts)) continue;
		if (context.graph.outDegree(path) > 0) continue;
		findings.push({
			id: findingId(DETECTOR_ID, 'R3', [path]),
			kind: DETECTOR_ID,
			confidence: R3_MOC_WITHOUT_CHILDREN.confidence,
			notes: [path],
			explanation: `MOC ${path} links to no notes; a map of content without children is empty.`,
			suggestion: { kind: 'add-children', payload: { moc: path } },
		});
	}
	return findings;
});

/**
 * R4 contradictory relation: the same note links one target under both `up`
 * and `down`; one of the two directions must be wrong.
 */
export const R4_CONTRADICTORY_RELATION: IncongruenceRule = defineRule('R4', 0.7, (context) => {
	const findings: Finding[] = [];
	for (const source of context.graph.sortedNotes) {
		const keysByTarget = new Map<string, Set<string>>();
		for (const edge of context.graph.edgesFrom(source)) {
			const target = edge.target;
			const key = edge.provenanceKey;
			if (target === null || target === source || !context.graph.isNote(target)) continue;
			if (key === undefined || !RELATION_PAIR.has(key)) continue;
			let keys = keysByTarget.get(target);
			if (!keys) {
				keys = new Set();
				keysByTarget.set(target, keys);
			}
			keys.add(key);
		}
		for (const target of [...keysByTarget.keys()].sort(compareCodeUnits)) {
			const keys = keysByTarget.get(target);
			if (keys === undefined || keys.size < 2) continue;
			const sortedKeys = [...keys].sort(compareCodeUnits);
			findings.push({
				id: findingId(DETECTOR_ID, 'R4', [source, target]),
				kind: DETECTOR_ID,
				confidence: R4_CONTRADICTORY_RELATION.confidence,
				notes: [source, target],
				explanation: `Note ${source} links ${target} under both up and down; one direction must be wrong.`,
				suggestion: {
					kind: 'resolve-conflict',
					payload: { note: source, target, keys: sortedKeys },
				},
			});
		}
	}
	return findings;
});

/** The shipped rule list, in stable order. */
export const INCONGRUENCE_RULES: readonly IncongruenceRule[] = Object.freeze([
	R1_MULTI_VALUE,
	R2_UP_POINTS_DEEPER,
	R3_MOC_WITHOUT_CHILDREN,
	R4_CONTRADICTORY_RELATION,
]);

/**
 * Runs a rule list over one context: flattens, dedupes by id (the first rule in
 * order wins a collision) and sorts by (kind, id) for a canonical output.
 */
export function runIncongruenceRules(
	context: DetectionContext,
	rules: readonly IncongruenceRule[] = INCONGRUENCE_RULES,
): Finding[] {
	const byId = new Map<string, Finding>();
	for (const rule of rules) {
		for (const finding of rule.evaluate(context)) {
			if (!byId.has(finding.id)) byId.set(finding.id, finding);
		}
	}
	return [...byId.values()].sort(
		(a, b) => compareCodeUnits(a.kind, b.kind) || compareCodeUnits(a.id, b.id),
	);
}

/** The semantic-incongruence detector: the registry behind one Detector. */
export const semanticIncongruences: Detector = {
	id: DETECTOR_ID,
	detect(context: DetectionContext): Finding[] {
		return runIncongruenceRules(context);
	},
};
