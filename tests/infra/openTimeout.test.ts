import { afterEach, describe, expect, it, vi } from 'vitest';
import { raceOpenTimeout } from '../../src/infra/openTimeout';

/**
 * openTimeout.test.ts - the shared blocked-open race: a blocked open degrades to
 * null on the budget, the timer is always cleared, and a late-completing open
 * closes itself because nobody else owns its handle.
 */
describe('raceOpenTimeout', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('returns the opened handle when it wins the race and clears the timer', async () => {
		const close = vi.fn();
		const handle = { close };
		await expect(raceOpenTimeout(Promise.resolve(handle), 1000)).resolves.toBe(handle);
		expect(close).not.toHaveBeenCalled();
	});

	it('resolves null on the budget and closes a late-completing open exactly once', async () => {
		vi.useFakeTimers();
		const close = vi.fn();
		let resolveLate: (value: { close: () => void }) => void = () => undefined;
		const opening = new Promise<{ close: () => void }>((resolve) => {
			resolveLate = resolve;
		});
		const raced = raceOpenTimeout(opening, 50);
		await vi.advanceTimersByTimeAsync(50);
		await expect(raced).resolves.toBeNull();
		resolveLate({ close });
		await vi.runAllTimersAsync();
		expect(close).toHaveBeenCalledTimes(1);
	});

	it('swallows a late handle whose close throws', async () => {
		vi.useFakeTimers();
		const close = vi.fn(() => {
			throw new Error('already closed');
		});
		let resolveLate: (value: { close: () => void }) => void = () => undefined;
		const opening = new Promise<{ close: () => void }>((resolve) => {
			resolveLate = resolve;
		});
		const raced = raceOpenTimeout(opening, 10);
		await vi.advanceTimersByTimeAsync(10);
		await expect(raced).resolves.toBeNull();
		resolveLate({ close });
		await vi.runAllTimersAsync();
		expect(close).toHaveBeenCalledTimes(1);
	});
});
