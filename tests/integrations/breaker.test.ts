import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	CircuitBreaker,
	DEFAULT_BREAKER_CONSTANTS,
	type BreakerTransition,
} from '../../src/integrations/breaker';
import type { IntegrationError } from '../../src/integrations/ports';
import { createDeferred } from './fakes';

afterEach(() => {
	vi.useRealTimers();
});

const fail = (): never => {
	throw new Error('boom');
};

describe('CircuitBreaker policy', () => {
	it('stays closed after one failure and opens after two consecutive failed calls', async () => {
		const breaker = new CircuitBreaker('datacore', { now: () => 0 });
		const first = await breaker.execute(fail);
		expect(first.ok).toBe(false);
		expect(first).toEqual({
			ok: false,
			error: { kind: 'unavailable', adapter: 'datacore', detail: 'boom' },
		});
		expect(breaker.state).toBe('closed');

		// A success between failures resets the consecutive counter.
		await expect(breaker.execute(() => 'fine')).resolves.toEqual({ ok: true, value: 'fine' });
		const second = await breaker.execute(fail);
		expect(second.ok).toBe(false);
		expect(breaker.state).toBe('closed');
		const third = await breaker.execute(fail);
		expect(third.ok).toBe(false);
		expect(breaker.state).toBe('open');
	});

	it('retries at most once while closed and a successful retry resets failures', async () => {
		const breaker = new CircuitBreaker('datacore', { now: () => 0 });
		const attempts: number[] = [];
		const failing = await breaker.execute((attempt) => {
			attempts.push(attempt);
			throw new Error(`fail-${attempt}`);
		});
		expect(attempts).toEqual([1, 2]);
		expect(failing).toEqual({
			ok: false,
			error: { kind: 'unavailable', adapter: 'datacore', detail: 'fail-2' },
		});
		// One failed protected call (even with its retry) is one consecutive failure.
		expect(breaker.state).toBe('closed');

		const flaky = await breaker.execute((attempt) => {
			attempts.push(attempt);
			if (attempt === 1) throw new Error('transient');
			return 'recovered';
		});
		expect(flaky).toEqual({ ok: true, value: 'recovered' });
		expect(attempts).toEqual([1, 2, 1, 2]);

		// The successful protected call reset the consecutive failure count.
		await breaker.execute((attempt) => {
			attempts.push(attempt);
			throw new Error('again');
		});
		expect(breaker.state).toBe('closed');
	});

	it('returns typed circuit_open with zero calls while open and enters half_open after 60 s', async () => {
		let now = 1_000;
		const breaker = new CircuitBreaker('datacore', { now: () => now });
		let calls = 0;
		const countedFail = (): never => {
			calls += 1;
			throw new Error('boom');
		};

		await breaker.execute(countedFail);
		await breaker.execute(countedFail);
		expect(breaker.state).toBe('open');
		expect(calls).toBe(4);

		calls = 0;
		const refused = await breaker.execute(countedFail);
		expect(refused).toEqual({
			ok: false,
			error: { kind: 'circuit_open', adapter: 'datacore', retryAt: 61_000 },
		});
		expect(calls).toBe(0);

		now += 59_999;
		expect(breaker.state).toBe('open');
		const stillRefused = await breaker.execute(countedFail);
		expect(stillRefused.ok).toBe(false);
		expect(calls).toBe(0);

		now += 1;
		expect(breaker.state).toBe('half_open');
	});

	it('admits exactly one half-open probe, refuses concurrent callers and settles the outcome', async () => {
		let now = 0;
		const breaker = new CircuitBreaker('datacore', { now: () => now });
		await breaker.execute(fail);
		await breaker.execute(fail);
		now = 60_000;
		expect(breaker.state).toBe('half_open');

		let probeCalls = 0;
		const deferred = createDeferred<string>();
		const probe = breaker.execute(() => {
			probeCalls += 1;
			return deferred.promise;
		});
		const concurrent = await breaker.execute(() => {
			probeCalls += 1;
			return 'nope';
		});
		expect(concurrent.ok).toBe(false);
		if (!concurrent.ok) {
			expect(concurrent.error.kind).toBe('circuit_open');
			expect(concurrent.error.adapter).toBe('datacore');
		}
		expect(probeCalls).toBe(1);
		expect(breaker.state).toBe('half_open');

		deferred.release('probe-ok');
		await expect(probe).resolves.toEqual({ ok: true, value: 'probe-ok' });
		expect(breaker.state).toBe('closed');

		// Reopen at 60_000 and wait for the next cooldown window.
		await breaker.execute(fail);
		await breaker.execute(fail);
		expect(breaker.state).toBe('open');
		now = 120_000;
		expect(breaker.state).toBe('half_open');

		// A failed probe makes exactly one attempt and restarts the cooldown from failure time.
		let probeAttempts = 0;
		const failedProbe = await breaker.execute(() => {
			probeAttempts += 1;
			throw new Error('probe boom');
		});
		expect(probeAttempts).toBe(1);
		expect(failedProbe).toEqual({
			ok: false,
			error: { kind: 'unavailable', adapter: 'datacore', detail: 'probe boom' },
		});
		expect(breaker.state).toBe('open');

		now = 179_999;
		const beforeRetry = await breaker.execute(fail);
		expect(beforeRetry.ok).toBe(false);
		if (!beforeRetry.ok) {
			expect(beforeRetry.error).toEqual({
				kind: 'circuit_open',
				adapter: 'datacore',
				retryAt: 180_000,
			});
		}
		now = 180_000;
		expect(breaker.state).toBe('half_open');
	});

	it('converts a closed-state sync throw to the default mapped IntegrationError and never escapes', async () => {
		const breaker = new CircuitBreaker('datacore', {
			now: () => 0,
			constants: { retryBudget: 0 },
		});
		let calls = 0;
		const result = await breaker.execute(() => {
			calls += 1;
			throw new Error('sync boom');
		});
		expect(calls).toBe(1);
		expect(result).toEqual({
			ok: false,
			error: { kind: 'unavailable', adapter: 'datacore', detail: 'sync boom' },
		});

		const custom: IntegrationError = {
			kind: 'query_failed',
			adapter: 'datacore',
			message: 'custom mapper',
		};
		const mapped = await breaker.execute(
			() => {
				throw new Error('ignored');
			},
			() => custom,
		);
		expect(mapped).toEqual({ ok: false, error: custom });
	});

	it('maps a hostile thrown value to a typed error instead of rejecting', async () => {
		const breaker = new CircuitBreaker('datacore', {
			now: () => 0,
			constants: { retryBudget: 0 },
		});
		const revoked = Proxy.revocable({}, {});
		revoked.revoke();
		const result = await breaker.execute(() => {
			// eslint-disable-next-line @typescript-eslint/only-throw-error -- a hostile non-Error throw is the behavior under test
			throw revoked.proxy;
		});
		expect(result).toEqual({
			ok: false,
			error: {
				kind: 'unavailable',
				adapter: 'datacore',
				detail: 'unknown integration failure',
			},
		});
	});

	it('times out a half-open probe at the call timeout and clears its timer', async () => {
		vi.useFakeTimers();
		const baseline = vi.getTimerCount();
		let now = 0;
		const breaker = new CircuitBreaker('datacore', { now: () => now });
		await breaker.execute(fail);
		await breaker.execute(fail);
		now = 60_000;
		expect(breaker.state).toBe('half_open');

		const hanging = breaker.execute(() => new Promise<never>(() => undefined));
		expect(vi.getTimerCount()).toBe(baseline + 1);
		let settled = false;
		void hanging.then(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(999);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		const result = await hanging;
		expect(settled).toBe(true);
		expect(result).toEqual({
			ok: false,
			error: { kind: 'timeout', adapter: 'datacore', timeoutMs: 1_000 },
		});
		expect(breaker.state).toBe('open');
		expect(vi.getTimerCount()).toBe(baseline);
	});

	it('times out each closed attempt at callTimeoutMs, retries once and clears every timer', async () => {
		vi.useFakeTimers();
		const baseline = vi.getTimerCount();
		const breaker = new CircuitBreaker('datacore', { now: () => 0 });
		const promise = breaker.execute(() => new Promise<never>(() => undefined));
		let settled = false;
		void promise.then(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(1_000);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1_000);
		const result = await promise;
		expect(settled).toBe(true);
		expect(result).toEqual({
			ok: false,
			error: { kind: 'timeout', adapter: 'datacore', timeoutMs: 1_000 },
		});
		expect(breaker.state).toBe('closed');
		expect(vi.getTimerCount()).toBe(baseline);
	});

	it('produces no unhandled rejection when the operation rejects after its timeout', async () => {
		vi.useFakeTimers();
		const unhandled: unknown[] = [];
		const handler = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on('unhandledRejection', handler);
		try {
			const breaker = new CircuitBreaker('datacore', {
				now: () => 0,
				constants: { retryBudget: 0 },
			});
			const deferred = createDeferred<string>();
			const promise = breaker.execute(() => deferred.promise);
			await vi.advanceTimersByTimeAsync(1_000);
			await expect(promise).resolves.toEqual({
				ok: false,
				error: { kind: 'timeout', adapter: 'datacore', timeoutMs: 1_000 },
			});
			deferred.reject(new Error('late rejection'));
			await Promise.resolve();
			await Promise.resolve();
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', handler);
		}
	});

	it('notifies onStateChange and subscribe listeners on every transition and unsubscribes cleanly', async () => {
		let now = 0;
		const transitions: BreakerTransition[] = [];
		const depsSeen: BreakerTransition[] = [];
		const breaker = new CircuitBreaker('breadcrumbs', {
			now: () => now,
			onStateChange: (transition) => {
				depsSeen.push(transition);
			},
		});
		const unsubscribe = breaker.subscribe((transition) => {
			transitions.push(transition);
		});

		await breaker.execute(fail);
		await breaker.execute(fail);
		now = 60_000;
		expect(breaker.state).toBe('half_open');
		await breaker.execute(() => 'ok');
		await breaker.execute(fail);
		await breaker.execute(fail);
		now = 120_000;
		await breaker.execute(fail);

		expect(transitions.map((transition) => `${transition.from}>${transition.to}`)).toEqual([
			'closed>open',
			'open>half_open',
			'half_open>closed',
			'closed>open',
			'open>half_open',
			'half_open>open',
		]);
		expect(depsSeen).toEqual(transitions);
		expect(transitions.every((transition) => transition.adapter === 'breadcrumbs')).toBe(true);
		expect(transitions[0]?.at).toBe(0);
		expect(transitions[1]?.at).toBe(60_000);
		expect(transitions[5]?.at).toBe(120_000);

		unsubscribe();
		now = 180_000;
		expect(breaker.state).toBe('half_open');
		await breaker.execute(() => 'ok');
		expect(transitions).toHaveLength(6);
		expect(depsSeen).toHaveLength(8);
	});

	it('exposes frozen defaults and tunes constants per instance without mutating them', async () => {
		expect(Object.isFrozen(DEFAULT_BREAKER_CONSTANTS)).toBe(true);
		expect(DEFAULT_BREAKER_CONSTANTS).toEqual({
			failureThreshold: 2,
			cooldownMs: 60_000,
			callTimeoutMs: 1_000,
			retryBudget: 1,
		});
		const before = { ...DEFAULT_BREAKER_CONSTANTS };

		let now = 0;
		const breaker = new CircuitBreaker('smart-connections', {
			now: () => now,
			constants: { failureThreshold: 1, cooldownMs: 10, callTimeoutMs: 50, retryBudget: 0 },
		});
		let attempts = 0;
		await breaker.execute(() => {
			attempts += 1;
			throw new Error('once');
		});
		expect(attempts).toBe(1);
		expect(breaker.state).toBe('open');
		now = 10;
		expect(breaker.state).toBe('half_open');
		expect(breaker.constants).toEqual({
			failureThreshold: 1,
			cooldownMs: 10,
			callTimeoutMs: 50,
			retryBudget: 0,
		});
		expect(DEFAULT_BREAKER_CONSTANTS).toEqual(before);
	});

	it('uses the wall clock when no clock is injected', () => {
		const breaker = new CircuitBreaker('datacore');
		expect(breaker.state).toBe('closed');
	});
});
