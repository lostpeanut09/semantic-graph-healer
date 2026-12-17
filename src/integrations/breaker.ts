/**
 * Pure circuit breaker for the optional ecosystem integrations.
 *
 * Policy (locked; tune via constructor constants without mutating the frozen
 * defaults): a closed breaker opens after `failureThreshold` (2) consecutive
 * failed protected calls; an open breaker returns the typed `circuit_open`
 * result with zero calls until `cooldownMs` (60 s) has elapsed on the injected
 * clock; the half-open state admits exactly one probe (no retry budget) whose
 * success closes and whose failure reopens and restarts the cooldown. While
 * closed one protected call retries at most `retryBudget` (1) times, and each
 * attempt races `callTimeoutMs` (1 s) with the timer always cleared in
 * `finally`.
 *
 * No `obsidian` import and no dependency: the clock, timers and listener seams
 * are injected so tests stay deterministic with fake timers. Every thrown or
 * rejected foreign operation is mapped into the shared serializable
 * `IntegrationError` union - the breaker never lets it escape.
 */
import type {
	IntegrationError,
	IntegrationName,
	IntegrationResult,
} from './ports';

/** Tunable breaker policy constants: threshold, cooldown, timeout and retry budget. */
export interface BreakerConstants {
	readonly failureThreshold: number;
	readonly cooldownMs: number;
	readonly callTimeoutMs: number;
	readonly retryBudget: number;
}

/** The frozen policy defaults shared by every breaker instance. */
export const DEFAULT_BREAKER_CONSTANTS: BreakerConstants = Object.freeze({
	failureThreshold: 2,
	cooldownMs: 60_000,
	callTimeoutMs: 1_000,
	retryBudget: 1,
});

/** The breaker's lifecycle state: closed, open or half-open. */
export type BreakerState = 'closed' | 'open' | 'half_open';

/** One real state transition delivered to `onStateChange` and subscribers. */
export interface BreakerTransition {
	readonly adapter: IntegrationName;
	readonly from: BreakerState;
	readonly to: BreakerState;
	readonly at: number;
}

/** Subscriber notified of every real breaker state transition. */
export type BreakerStateListener = (transition: BreakerTransition) => void;

/** Opaque timer handle: accepts both DOM numeric ids and Node timer objects. */
export type BreakerTimerHandle = number | object;
/** Schedules the call-timeout timer (injectable for deterministic tests). */
export type BreakerSetTimer = (callback: () => void, ms: number) => BreakerTimerHandle;
/** Clears a timer created by {@link BreakerSetTimer}. */
export type BreakerClearTimer = (handle: BreakerTimerHandle) => void;
/** Maps a foreign thrown value into the serializable integration error union. */
export type BreakerErrorMapper = (cause: unknown) => IntegrationError;

/** Everything a breaker accepts: clock, timers, policy overrides, listeners and mapper. */
export interface BreakerDeps {
	readonly now?: () => number;
	readonly setTimeout?: BreakerSetTimer;
	readonly clearTimeout?: BreakerClearTimer;
	readonly constants?: Partial<BreakerConstants>;
	readonly onStateChange?: BreakerStateListener;
	readonly mapError?: BreakerErrorMapper;
}

type AttemptOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: IntegrationError };

const defaultSetTimer: BreakerSetTimer = (callback, ms) => window.setTimeout(callback, ms);
const defaultClearTimer: BreakerClearTimer = (handle) =>
	window.clearTimeout(handle as number);

function finiteOr(value: number, fallback: number): number {
	return Number.isFinite(value) ? value : fallback;
}

/** Resolves per-instance overrides into a fresh frozen constants object. */
function resolveConstants(overrides: Partial<BreakerConstants> | undefined): BreakerConstants {
	const merged = { ...DEFAULT_BREAKER_CONSTANTS, ...overrides };
	return Object.freeze({
		failureThreshold: Math.max(
			1,
			Math.trunc(
				finiteOr(merged.failureThreshold, DEFAULT_BREAKER_CONSTANTS.failureThreshold),
			),
		),
		cooldownMs: Math.max(
			0,
			finiteOr(merged.cooldownMs, DEFAULT_BREAKER_CONSTANTS.cooldownMs),
		),
		callTimeoutMs: Math.max(
			1,
			finiteOr(merged.callTimeoutMs, DEFAULT_BREAKER_CONSTANTS.callTimeoutMs),
		),
		retryBudget: Math.max(
			0,
			Math.trunc(finiteOr(merged.retryBudget, DEFAULT_BREAKER_CONSTANTS.retryBudget)),
		),
	});
}

/**
 * One circuit breaker per adapter name. `execute` is the only call surface:
 * it runs the operation through the attempt/timeout budget and always resolves
 * a serializable {@link IntegrationResult} - never rejects.
 */
export class CircuitBreaker {
	private currentState: BreakerState = 'closed';
	private openedAt = 0;
	private consecutiveFailures = 0;
	private probeInFlight = false;
	private readonly listeners = new Set<BreakerStateListener>();
	private readonly constantsValue: BreakerConstants;
	private readonly clock: () => number;
	private readonly setTimer: BreakerSetTimer;
	private readonly clearTimer: BreakerClearTimer;

	constructor(
		readonly adapter: IntegrationName,
		private readonly deps: BreakerDeps = {},
	) {
		this.constantsValue = resolveConstants(deps.constants);
		this.clock = deps.now ?? (() => Date.now());
		this.setTimer = deps.setTimeout ?? defaultSetTimer;
		this.clearTimer = deps.clearTimeout ?? defaultClearTimer;
	}

	/** The resolved, frozen constants this instance runs with. */
	get constants(): BreakerConstants {
		return this.constantsValue;
	}

	/** The current state; reading it applies the clock-driven cooldown expiry. */
	get state(): BreakerState {
		this.refreshState(this.clock());
		return this.currentState;
	}

	/** Registers a transition listener; returns an idempotent unsubscribe. */
	subscribe(listener: BreakerStateListener): () => void {
		this.listeners.add(listener);
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			this.listeners.delete(listener);
		};
	}

	/**
	 * Runs one protected operation under the breaker policy. The operation
	 * receives the 1-based attempt number; a closed-state call runs at most
	 * `1 + retryBudget` attempts and a half-open probe exactly one. Resolves
	 * `{ok:false}` with a typed IntegrationError for every failure mode -
	 * open circuit, timeout or mapped throw/rejection.
	 */
	async execute<T>(
		operation: (attempt: number) => T | Promise<T>,
		mapError?: BreakerErrorMapper,
	): Promise<IntegrationResult<T>> {
		const mapper: BreakerErrorMapper =
			mapError ?? this.deps.mapError ?? ((cause: unknown) => this.defaultMapper(cause));
		const now = this.clock();
		this.refreshState(now);
		if (this.currentState === 'open') {
			return { ok: false, error: this.circuitOpenError(now) };
		}
		if (this.currentState === 'half_open') {
			if (this.probeInFlight) return { ok: false, error: this.circuitOpenError(now) };
			return this.runProbe(operation, mapper);
		}
		return this.runClosed(operation, mapper);
	}

	/** Transitions open -> half_open once the cooldown has elapsed on the clock. */
	private refreshState(now: number): void {
		if (this.currentState !== 'open') return;
		if (now < this.openedAt + this.constantsValue.cooldownMs) return;
		this.transition('half_open', now);
	}

	private transition(next: BreakerState, at: number): void {
		const from = this.currentState;
		if (from === next) return;
		this.currentState = next;
		const change: BreakerTransition = { adapter: this.adapter, from, to: next, at };
		const onStateChange = this.deps.onStateChange;
		if (onStateChange !== undefined) {
			try {
				onStateChange(change);
			} catch {
				// A listener failure never breaks the breaker's transition.
			}
		}
		for (const listener of [...this.listeners]) {
			try {
				listener(change);
			} catch {
				// One hostile listener never starves the remaining subscribers.
			}
		}
	}

	private circuitOpenError(now: number): IntegrationError {
		const retryAt =
			this.currentState === 'open'
				? this.openedAt + this.constantsValue.cooldownMs
				: now + this.constantsValue.cooldownMs;
		return { kind: 'circuit_open', adapter: this.adapter, retryAt };
	}

	private async runClosed<T>(
		operation: (attempt: number) => T | Promise<T>,
		mapper: BreakerErrorMapper,
	): Promise<IntegrationResult<T>> {
		const attempts = 1 + this.constantsValue.retryBudget;
		let lastError: IntegrationError | null = null;
		for (let attempt = 1; attempt <= attempts; attempt += 1) {
			const outcome = await this.runAttempt(operation, attempt, mapper);
			if (outcome.ok) {
				this.consecutiveFailures = 0;
				return { ok: true, value: outcome.value };
			}
			lastError = outcome.error;
		}
		if (lastError === null) {
			// retryBudget is clamped >= 0, so at least one attempt always ran;
			// this guard keeps the return total if that invariant ever changes.
			lastError = this.defaultMapper(new Error('circuit breaker: no attempt ran'));
		}
		if (this.currentState === 'closed') {
			this.consecutiveFailures += 1;
			if (this.consecutiveFailures >= this.constantsValue.failureThreshold) {
				const now = this.clock();
				this.openedAt = now;
				this.transition('open', now);
			}
		}
		return { ok: false, error: lastError };
	}

	private async runProbe<T>(
		operation: (attempt: number) => T | Promise<T>,
		mapper: BreakerErrorMapper,
	): Promise<IntegrationResult<T>> {
		this.probeInFlight = true;
		try {
			const outcome = await this.runAttempt(operation, 1, mapper);
			if (outcome.ok) {
				this.consecutiveFailures = 0;
				this.transition('closed', this.clock());
				return { ok: true, value: outcome.value };
			}
			// A failed probe is decisive: reopen and restart the cooldown from
			// the failure time, never burning a retry inside the probe.
			this.consecutiveFailures = this.constantsValue.failureThreshold;
			const now = this.clock();
			this.openedAt = now;
			this.transition('open', now);
			return { ok: false, error: outcome.error };
		} finally {
			this.probeInFlight = false;
		}
	}

	/**
	 * One bounded attempt: converts sync throws and rejections into the mapped
	 * IntegrationError, races the injected timeout timer and always clears it.
	 */
	private async runAttempt<T>(
		operation: (attempt: number) => T | Promise<T>,
		attempt: number,
		mapper: BreakerErrorMapper,
	): Promise<AttemptOutcome<T>> {
		const timeoutMs = this.constantsValue.callTimeoutMs;
		let timer: BreakerTimerHandle | undefined;
		const timeout = new Promise<{ readonly ok: false; readonly error: IntegrationError }>(
			(resolve) => {
				timer = this.setTimer(() => {
					resolve({
						ok: false,
						error: { kind: 'timeout', adapter: this.adapter, timeoutMs },
					});
				}, timeoutMs);
			},
		);
		try {
			return await Promise.race([
				Promise.resolve()
					.then(() => operation(attempt))
					.then(
						(value: T): AttemptOutcome<T> => ({ ok: true, value }),
						(cause: unknown): AttemptOutcome<T> => ({
							ok: false,
							error: this.mapCause(mapper, cause),
						}),
					),
				timeout,
			]);
		} finally {
			if (timer !== undefined) this.clearTimer(timer);
		}
	}

	private mapCause(mapper: BreakerErrorMapper, cause: unknown): IntegrationError {
		try {
			return mapper(cause);
		} catch {
			return this.defaultMapper(cause);
		}
	}

	private defaultMapper(cause: unknown): IntegrationError {
		const detail =
			cause instanceof Error
				? cause.message
				: typeof cause === 'string'
					? cause
					: 'unknown integration failure';
		return { kind: 'unavailable', adapter: this.adapter, detail };
	}
}
