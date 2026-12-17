/**
 * Optional Smart Connections similarity adapter (INT-03) - signature stub.
 *
 * The real implementation lands in the GREEN commits of plan 12-05: guarded
 * structural reads of the Smart Environment v3 similarity surfaces, zod
 * normalization to clamped `{path, score}` matches, and a bounded read-only
 * `.smart-env` inline-vector ajson fallback. This stub exists only so the RED
 * test suites compile and fail on their planned assertions instead of on a
 * missing import.
 */
import { err } from '../model/errors';
import type { CircuitBreaker } from './breaker';
import type { HiddenVaultReader, IntegrationPort, IntegrationResult } from './ports';

const SMART_CONNECTIONS = 'smart-connections' as const;

/** One normalized similarity hit: a vault-relative note path and a clamped score. */
export interface SmartSimilarityMatch {
	readonly path: string;
	readonly score: number;
}

/** Every hard cap the adapter applies to foreign surfaces and hidden files. */
export interface SmartConnectionsLimits {
	readonly maxFileBytes: number;
	readonly maxFiles: number;
	readonly totalBytes: number;
	readonly maxVectorDim: number;
	readonly maxRawResults: number;
	readonly defaultLimit: number;
	readonly maxLimit: number;
}

/** Production caps (T-12-11): 1 MB/file, 200 files, 8 MB total, 4096 dims, 500 raw, limit 1..50. */
export const SMART_CONNECTIONS_LIMITS: SmartConnectionsLimits = Object.freeze({
	maxFileBytes: 1_048_576,
	maxFiles: 200,
	totalBytes: 8_388_608,
	maxVectorDim: 4096,
	maxRawResults: 500,
	defaultLimit: 10,
	maxLimit: 50,
});

/** The capability gate: Phase 10's deep probe result, read-only. */
export interface SmartConnectionsGate {
	hasSmartSimilarity(): boolean;
}

export interface SmartConnectionsAdapterDeps {
	readonly gate: SmartConnectionsGate;
	readonly plugin: unknown;
	readonly reader?: HiddenVaultReader;
	readonly breaker: CircuitBreaker;
	readonly limits?: Partial<SmartConnectionsLimits>;
	readonly now?: () => number;
}

/** The similarity port: identity, readiness probe and one read-only call. */
export interface SmartConnectionsAdapter extends IntegrationPort {
	readonly name: 'smart-connections';
	findSimilar(
		path: string,
		limit?: number,
	): Promise<IntegrationResult<readonly SmartSimilarityMatch[]>>;
}

class StubSmartConnectionsAdapter implements SmartConnectionsAdapter {
	readonly name = SMART_CONNECTIONS;

	isAvailable(): boolean {
		return false;
	}

	findSimilar(): Promise<IntegrationResult<readonly SmartSimilarityMatch[]>> {
		return Promise.resolve(
			err({ kind: 'unavailable', adapter: SMART_CONNECTIONS, detail: 'not implemented' }),
		);
	}
}

export function createSmartConnectionsAdapter(
	deps: SmartConnectionsAdapterDeps,
): SmartConnectionsAdapter {
	void deps;
	return new StubSmartConnectionsAdapter();
}
