/**
 * DET-10 Semantic incongruence: four independently explainable rules over
 * sanitized note facts and hierarchy edges, each owning its confidence and its
 * repair suggestion. The rule registry is the composition seam: disabling a
 * noisy heuristic is filtering the array, never editing the detector.
 */
import type { DetectionContext, Detector, Finding } from '../types';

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

/** R1 multi-value frontmatter - RED stub. */
export const R1_MULTI_VALUE: IncongruenceRule = defineRule('R1', 0.4, () => []);

/** R2 up-points-deeper - RED stub. */
export const R2_UP_POINTS_DEEPER: IncongruenceRule = defineRule('R2', 0.5, () => []);

/** R3 MOC without children - RED stub. */
export const R3_MOC_WITHOUT_CHILDREN: IncongruenceRule = defineRule('R3', 0.6, () => []);

/** R4 contradictory relation - RED stub. */
export const R4_CONTRADICTORY_RELATION: IncongruenceRule = defineRule('R4', 0.7, () => []);

/** The shipped rule list, in stable order. */
export const INCONGRUENCE_RULES: readonly IncongruenceRule[] = [
	R1_MULTI_VALUE,
	R2_UP_POINTS_DEEPER,
	R3_MOC_WITHOUT_CHILDREN,
	R4_CONTRADICTORY_RELATION,
];

/** Runs a rule list and returns their findings - RED stub. */
export function runIncongruenceRules(
	_context: DetectionContext,
	_rules: readonly IncongruenceRule[] = INCONGRUENCE_RULES,
): Finding[] {
	return [];
}

/** The semantic-incongruence detector: RED stub. */
export const semanticIncongruences: Detector = {
	id: 'semantic-incongruence',
	detect(context: DetectionContext): Finding[] {
		return runIncongruenceRules(context);
	},
};
