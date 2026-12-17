/**
 * Composite metadata source: decorates the native port with optional
 * integration-derived edges under a loop-free refresh contract (T-12-15).
 */
import type { Result } from '../model/errors';
import type { TypedEdge } from '../model/graph';
import type { NoteFacts } from '../model/noteFacts';
import type { DirtySet, IMetadataSource } from '../ports/metadataSource';
import type { BreakerState, BreakerStateListener } from './breaker';
import type { IntegrationResult } from './ports';

/** Hard bound on the cached adapter edge lists and in-flight refreshes. */
export const COMPOSITE_MAX_PATHS = 5000;

/** The narrow adapter surface the composite reads: readiness plus one edge read. */
export interface CompositeAdapterPort {
	isAvailable(): boolean;
	edgesForPath(path: string): Promise<IntegrationResult<readonly TypedEdge[]>>;
}

/** The breaker surface the composite observes: current state plus transitions. */
export interface CompositeBreaker {
	readonly state: BreakerState;
	subscribe(listener: BreakerStateListener): () => void;
}

/** Everything the composite needs; all collaborators injected. */
export interface CompositeMetadataSourceDeps {
	readonly native: IMetadataSource;
	readonly adapter?: CompositeAdapterPort;
	readonly breaker: CompositeBreaker;
	readonly onInvalidate?: (paths: readonly string[]) => void;
	readonly maxPaths?: number;
}

/** The decorated port plus the two lifecycle seams the index and tests use. */
export interface CompositeMetadataSource extends IMetadataSource {
	whenIdle(): Promise<void>;
	dispose(): void;
}

class StubCompositeMetadataSource implements CompositeMetadataSource {
	protected readonly native: IMetadataSource;

	constructor(deps: CompositeMetadataSourceDeps) {
		this.native = deps.native;
	}

	edgesForPath(path: string): Result<TypedEdge[]> {
		return this.native.edgesForPath(path);
	}

	factsForPath(path: string): Result<NoteFacts> {
		return this.native.factsForPath(path);
	}

	get dirtyPaths(): DirtySet {
		return this.native.dirtyPaths;
	}

	drainDirtyPaths(): string[] {
		return this.native.drainDirtyPaths();
	}

	whenIdle(): Promise<void> {
		return Promise.resolve();
	}

	dispose(): void {
		// stub: no subscriptions or caches exist yet
	}
}

/** Builds the composite metadata source (signature stub). */
export function createCompositeMetadataSource(
	deps: CompositeMetadataSourceDeps,
): CompositeMetadataSource {
	return new StubCompositeMetadataSource(deps);
}
