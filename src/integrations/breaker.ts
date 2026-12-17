/**
 * Pure circuit breaker for the optional ecosystem integrations.
 *
 * RED stub: the exports exist with their final signatures so the breaker suite
 * fails on its assertions (not on a load error); the state machine lands in the
 * GREEN commit.
 */
import type { IntegrationError, IntegrationName, IntegrationResult } from './ports';

export interface BreakerConstants {
	readonly failureThreshold: number;
	readonly cooldownMs: number;
	readonly callTimeoutMs: number;
	readonly retryBudget: number;
}

export const DEFAULT_BREAKER_CONSTANTS: BreakerConstants = Object.freeze({
	failureThreshold: 2,
	cooldownMs: 60_000,
	callTimeoutMs: 1_000,
	retryBudget: 1,
});

export type BreakerState = 'closed' | 'open' | 'half_open';

export interface BreakerTransition {
	readonly adapter: IntegrationName;
	readonly from: BreakerState;
	readonly to: BreakerState;
	readonly at: number;
}

export type BreakerStateListener = (transition: BreakerTransition) => void;
export type BreakerTimerHandle = unknown;
export type BreakerSetTimer = (callback: () => void, ms: number) => BreakerTimerHandle;
export type BreakerClearTimer = (handle: BreakerTimerHandle) => void;
export type BreakerErrorMapper = (cause: unknown) => IntegrationError;

export interface BreakerDeps {
	readonly now?: () => number;
	readonly setTimeout?: BreakerSetTimer;
	readonly clearTimeout?: BreakerClearTimer;
	readonly constants?: Partial<BreakerConstants>;
	readonly onStateChange?: BreakerStateListener;
	readonly mapError?: BreakerErrorMapper;
}

export class CircuitBreaker {
	constructor(
		readonly adapter: IntegrationName,
		readonly deps: BreakerDeps = {},
	) {}

	get state(): BreakerState {
		return 'closed';
	}

	get constants(): BreakerConstants {
		return DEFAULT_BREAKER_CONSTANTS;
	}

	subscribe(listener: BreakerStateListener): () => void {
		void listener;
		return () => undefined;
	}

	execute<T>(
		operation: (attempt: number) => T | Promise<T>,
		mapError?: BreakerErrorMapper,
	): Promise<IntegrationResult<T>> {
		void operation;
		void mapError;
		return Promise.resolve({ ok: true, value: undefined as T });
	}
}
