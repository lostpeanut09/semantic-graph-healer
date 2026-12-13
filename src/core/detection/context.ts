/**
 * Builds the injected detection context: the one seam through which the worker,
 * the inline runner and hand-built tests provide identical inputs.
 */
import type { NoteFacts } from '../../model/noteFacts';
import { detectCommunities } from './communities';
import { DEFAULT_CONSTANTS, type DetectionConstants } from './constants';
import { prepareDerived } from './prepare';
import type { GraphView } from './graphView';
import { resolveOptions, type DetectionContext, type DetectionOptions } from './types';

/** Everything a caller may inject; every field has a documented default. */
export interface DetectionContextInput {
	readonly graph: GraphView;
	readonly notes?: ReadonlyMap<string, NoteFacts>;
	readonly communities?: ReadonlyMap<string, number>;
	readonly options?: DetectionOptions;
	readonly constants?: DetectionConstants;
	readonly now?: number;
	readonly analyzedAt?: number | null;
	readonly lastMetadataEventAt?: number | null;
}

const EMPTY_NOTES: ReadonlyMap<string, NoteFacts> = new Map();

/**
 * Builds the immutable context every detector reads.
 *
 * Precedence for the three stamps: explicit input fields win over the
 * DetectionOptions stamps - that is how the service's index timestamps reach
 * the context through `detect(options)` - which win over the defaults.
 */
export function createDetectionContext(input: DetectionContextInput): DetectionContext {
	const options = resolveOptions(input.options);
	return {
		graph: input.graph,
		notes: input.notes ?? EMPTY_NOTES,
		// The partition is a provider seam: an injected one wins verbatim, so
		// Phase 6 can swap Louvain in without touching a detector.
		communities: input.communities ?? detectCommunities(input.graph),
		derived: prepareDerived(input.graph),
		constants: input.constants ?? DEFAULT_CONSTANTS,
		options,
		now: input.now ?? options.now,
		analyzedAt: input.analyzedAt !== undefined ? input.analyzedAt : options.analyzedAt,
		lastMetadataEventAt:
			input.lastMetadataEventAt !== undefined ? input.lastMetadataEventAt : options.lastMetadataEventAt,
	};
}
