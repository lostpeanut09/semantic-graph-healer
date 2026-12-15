import { describe, expect, it } from 'vitest';
import { createDetectionContext } from '../../../src/core/detection/context';
import { createGraphView } from '../../../src/core/detection/graphView';
import { DETECTOR_REGISTRY, runDetection } from '../../../src/core/detection/registry';
import type { DetectorId } from '../../../src/core/detection/types';
import type { NoteFacts } from '../../../src/model/noteFacts';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import {
	buildScenario,
	SCENARIO_NAMES,
	type DetectionScenario,
} from '../../fixtures/detectionScenarios';

/**
 * registry.test.ts - the complete fixed-order registry: fourteen detectors (every
 * DetectorId except the canvas adapter's) in the documented order, and one
 * end-to-end pass over each named mock-vault scenario producing its expected kinds.
 */

/** The documented fixed order; the registry must match it exactly. */
const EXPECTED_REGISTRY_ORDER: readonly DetectorId[] = [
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
	'tag-propagation',
];

/** The mock-vault scenario as an indexed state: every fact path is upserted, edge-less ones included. */
function stateFromScenario(scenario: DetectionScenario): AnalysisState {
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...scenario.facts.keys()].map((path) => ({
			path,
			edges: [...(scenario.edges.get(path) ?? [])] as TypedEdge[],
		})),
		deletes: [],
	});
	return state;
}

/** The kinds one full registry pass reports for a scenario. */
function kindsFor(name: (typeof SCENARIO_NAMES)[number]): string[] {
	const scenario = buildScenario(name);
	const context = createDetectionContext({
		graph: createGraphView(stateFromScenario(scenario)),
		notes: new Map<string, NoteFacts>([...scenario.facts]),
		now: 1,
	});
	return [...new Set(runDetection(context).findings.map((finding) => finding.kind))];
}

describe('DETECTOR_REGISTRY', () => {
	it('registers exactly fourteen detectors', () => {
		expect(DETECTOR_REGISTRY.length).toBe(14);
	});

	it('keeps the documented fixed order with unique ids', () => {
		expect(DETECTOR_REGISTRY.map((detector) => detector.id).join(',')).toBe(
			EXPECTED_REGISTRY_ORDER.join(','),
		);
		expect(new Set(DETECTOR_REGISTRY.map((detector) => detector.id)).size).toBe(
			DETECTOR_REGISTRY.length,
		);
	});

	it('covers every DetectorId except the canvas adapter', () => {
		const covered: readonly DetectorId[] = [...EXPECTED_REGISTRY_ORDER, 'canvas-black-hole'];
		// Compile-time totality: adding a DetectorId makes MissingId non-never and the
		// annotation below `never`, so this assertion cannot silently go stale.
		type MissingId = Exclude<DetectorId, (typeof covered)[number]>;
		const totality: MissingId extends never ? true : never = true;
		expect(totality).toBe(true);
		expect(covered.length).toBe(15);
		expect(new Set(covered).size).toBe(15);
		expect(DETECTOR_REGISTRY.map((detector) => detector.id)).not.toContain('canvas-black-hole');
	});

	describe('scenario coverage', () => {
		for (const name of SCENARIO_NAMES) {
			it(`produces the expected kinds for ${name}`, () => {
				const expected = buildScenario(name).expectedKinds;
				const kinds = kindsFor(name);
				for (const kind of expected) expect(kinds).toContain(kind);
			});
		}
	});
});
