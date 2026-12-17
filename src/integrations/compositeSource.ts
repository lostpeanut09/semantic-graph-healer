/**
 * Composite metadata source: decorates the native port with optional
 * integration-derived edges (T-12-15).
 *
 * Refresh contract (loop-free by construction): adapter edges are refreshed
 * ONLY on a cache miss. A cache hit merges the cached adapter edges with the
 * native ones and returns - zero adapter calls, no in-flight entry, no
 * `onInvalidate` - so the invalidate -> re-index -> re-read cycle the index
 * service drives always terminates. `mergeEdges(adapterEdges, nativeEdges)`
 * keeps native edges on a strict confidence tie because `mergeEdges` keeps the
 * second (existing) argument on equal confidence.
 *
 * Every failure mode degrades to native-only edges: a failed or malformed
 * refresh stores nothing, an open breaker is never called, and a refresh that
 * resolves after the breaker left `closed` is discarded by generation. The
 * cache and the in-flight map are both bounded at `maxPaths`.
 */
import { ok, type Result } from '../model/errors';
import { mergeEdges, type TypedEdge } from '../model/graph';
import type { NoteFacts } from '../model/noteFacts';
import type { DirtySet, IMetadataSource } from '../ports/metadataSource';
import type { BreakerState, BreakerStateListener, BreakerTransition } from './breaker';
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

/** Locale-independent code-unit ordering (never `localeCompare`). */
function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeMaxPaths(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return COMPOSITE_MAX_PATHS;
	return Math.max(1, Math.trunc(value));
}

/** Runtime narrowing for a foreign refresh payload: only real edges are cached. */
function isEdge(value: unknown): value is TypedEdge {
	if (typeof value !== 'object' || value === null) return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.source === 'string' &&
		(record.target === null || typeof record.target === 'string') &&
		typeof record.kind === 'string' &&
		typeof record.confidence === 'number' &&
		typeof record.linktext === 'string' &&
		typeof record.provenance === 'string' &&
		typeof record.resolved === 'boolean'
	);
}

/** `Array.isArray` plus a per-element shape check a hostile proxy cannot turn into a throw. */
function isEdgeArray(value: unknown): value is readonly TypedEdge[] {
	try {
		return Array.isArray(value) && value.every((entry) => isEdge(entry));
	} catch {
		return false;
	}
}

class BreadcrumbsCompositeMetadataSource implements CompositeMetadataSource {
	private readonly native: IMetadataSource;
	private readonly adapter: CompositeAdapterPort | undefined;
	private readonly breaker: CompositeBreaker;
	private readonly onInvalidate: ((paths: readonly string[]) => void) | undefined;
	private readonly maxPaths: number;
	/** Adapter edges per path, insertion-ordered so the oldest entry evicts first. */
	private readonly cache = new Map<string, readonly TypedEdge[]>();
	/** One refresh per path; cleared on settle (same generation) or on a breaker transition. */
	private readonly inFlight = new Map<string, Promise<void>>();
	private readonly unsubscribe: () => void;
	/** Bumped on every breaker transition away from closed: stale refreshes never write. */
	private generation = 0;
	private disposed = false;

	constructor(deps: CompositeMetadataSourceDeps) {
		this.native = deps.native;
		this.adapter = deps.adapter;
		this.breaker = deps.breaker;
		this.onInvalidate = deps.onInvalidate;
		this.maxPaths = normalizeMaxPaths(deps.maxPaths);
		this.unsubscribe = deps.breaker.subscribe((transition) =>
			this.onBreakerTransition(transition),
		);
	}

	edgesForPath(path: string): Result<TypedEdge[]> {
		const nativeEdges = this.native.edgesForPath(path);
		if (!nativeEdges.ok) return nativeEdges;
		const cached = this.cache.get(path);
		if (cached !== undefined) {
			// A path dirtied since it was cached must refresh: drop the entry and
			// fall through to a cache miss (the refresh's own invalidation then
			// hits this cache, so the invalidate -> re-read loop still terminates).
			if (this.native.dirtyPaths.has(path)) {
				this.cache.delete(path);
			} else {
				// Cache hit: refresh-free by construction (no adapter call, no invalidation).
				return ok(mergeEdges(cached, nativeEdges.value));
			}
		}
		if (this.adapter === undefined || this.breaker.state === 'open') return nativeEdges;
		if (this.inFlight.has(path) || this.inFlight.size >= this.maxPaths) return nativeEdges;
		this.startRefresh(path);
		return nativeEdges;
	}

	factsForPath(path: string): Result<NoteFacts> {
		return this.native.factsForPath(path);
	}

	get dirtyPaths(): DirtySet {
		return this.native.dirtyPaths;
	}

	/**
	 * Drains the native dirty set AND evicts every drained path's cached adapter
	 * edges: the index pass reads those paths right after draining, so the cache
	 * must not serve stale adapter edges for a note that just changed.
	 */
	drainDirtyPaths(): string[] {
		const paths = this.native.drainDirtyPaths();
		for (const path of paths) this.cache.delete(path);
		return paths;
	}

	/** Resolves once every refresh started so far has settled; never rejects. */
	whenIdle(): Promise<void> {
		return Promise.all([...this.inFlight.values()]).then(
			() => undefined,
			() => undefined,
		);
	}

	/** Unsubscribes, drops every cached edge and discards any late refresh. Idempotent. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.generation += 1;
		this.unsubscribe();
		this.cache.clear();
		this.inFlight.clear();
	}

	private startRefresh(path: string): void {
		const adapter = this.adapter;
		if (adapter === undefined) return;
		let available = false;
		try {
			available = adapter.isAvailable();
		} catch {
			available = false;
		}
		if (!available) return;
		const generation = this.generation;
		let pending: Promise<IntegrationResult<readonly TypedEdge[]>>;
		try {
			pending = adapter.edgesForPath(path);
		} catch {
			return;
		}
		const refresh = Promise.resolve(pending).then(
			(result) => {
				this.settleRefresh(path, generation, result);
			},
			() => {
				// A rejected adapter read is a failed refresh: nothing cached, nothing retried.
				if (generation === this.generation) this.inFlight.delete(path);
			},
		);
		this.inFlight.set(path, refresh);
	}

	private settleRefresh(
		path: string,
		generation: number,
		result: IntegrationResult<readonly TypedEdge[]>,
	): void {
		// A refresh resolving after a breaker transition is discarded: no cache
		// write and no second onInvalidate.
		if (generation !== this.generation || this.disposed) return;
		this.inFlight.delete(path);
		if (!result.ok || !isEdgeArray(result.value)) return;
		this.cache.delete(path);
		this.cache.set(path, result.value);
		while (this.cache.size > this.maxPaths) {
			const oldest = this.cache.keys().next().value;
			if (oldest === undefined) break;
			this.cache.delete(oldest);
		}
		this.invalidate([path]);
	}

	private onBreakerTransition(transition: BreakerTransition): void {
		if (transition.to === 'closed') return;
		this.generation += 1;
		const tracked = [...new Set([...this.cache.keys(), ...this.inFlight.keys()])].sort(
			compareCodeUnits,
		);
		this.cache.clear();
		this.inFlight.clear();
		if (tracked.length > 0) this.invalidate(tracked);
	}

	private invalidate(paths: readonly string[]): void {
		if (this.onInvalidate === undefined) return;
		try {
			this.onInvalidate(paths);
		} catch {
			// One failing consumer never breaks the refresh contract or the breaker listener.
		}
	}
}

/** Builds the composite metadata source over the native port and one optional adapter. */
export function createCompositeMetadataSource(
	deps: CompositeMetadataSourceDeps,
): CompositeMetadataSource {
	return new BreadcrumbsCompositeMetadataSource(deps);
}
