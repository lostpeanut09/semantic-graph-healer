import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RefreshScheduler } from '../../src/services/refreshScheduler';
import { REPAIR_REPORT_EVENT } from '../../src/services/repairService';
import type { BatchReport } from '../../src/core/repair/repairPlan';
import { err, ok, type Result } from '../../src/model/errors';

/**
 * Post-mutation refresh (REP-13): reports published on `sgh:repair-report`
 * AFTER the executor returns schedule ONE debounced (500 ms) coalesced tick
 * running detection `run()` then `analyze()`. The subscription is
 * post-execution by construction, so a tick can never run inside the write
 * queue (P8-7); coalescing bounds the storm on large vaults (T-08-11).
 */

const report = (state: BatchReport['state']): BatchReport => ({
	batchId: 'batch-1',
	planId: 'plan-1',
	state,
	files: [],
});

const dispatch = (reports: EventTarget, state: BatchReport['state']): void => {
	reports.dispatchEvent(new CustomEvent(REPAIR_REPORT_EVENT, { detail: report(state) }));
};

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
}

const deferred = <T>(): Deferred<T> => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
};

const okVoid = (): Result<unknown> => ok(undefined);

describe('RefreshScheduler', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	const makeScheduler = () => {
		const reports = new EventTarget();
		const order: string[] = [];
		const log = vi.fn<(message: string) => void>();
		const run = vi.fn(async () => {
			order.push('run');
			return okVoid();
		});
		const analyze = vi.fn(async () => {
			order.push('analyze');
			return okVoid();
		});
		const scheduler = new RefreshScheduler({
			reports,
			detection: { run, analyze },
			log: (message) => log(message),
		});
		return { reports, scheduler, order, log, run, analyze };
	};

	it('runs run() then analyze() once, 500 ms after an applied report', async () => {
		const { reports, scheduler, order, run, analyze } = makeScheduler();

		dispatch(reports, 'applied');
		await vi.advanceTimersByTimeAsync(499);
		expect(run).not.toHaveBeenCalled();
		expect(analyze).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(run).toHaveBeenCalledTimes(1);
		expect(analyze).toHaveBeenCalledTimes(1);
		expect(order).toEqual(['run', 'analyze']);

		scheduler.dispose();
	});

	it('also schedules on partial batches and successful undos', async () => {
		const { reports, scheduler, run } = makeScheduler();

		dispatch(reports, 'partial');
		await vi.advanceTimersByTimeAsync(500);
		expect(run).toHaveBeenCalledTimes(1);

		dispatch(reports, 'undone');
		await vi.advanceTimersByTimeAsync(500);
		expect(run).toHaveBeenCalledTimes(2);

		scheduler.dispose();
	});

	it('never schedules for rolled-back-entirely or prepared reports', async () => {
		const { reports, scheduler, run, analyze } = makeScheduler();

		dispatch(reports, 'rolled-back');
		dispatch(reports, 'prepared');
		await vi.advanceTimersByTimeAsync(5000);

		expect(run).not.toHaveBeenCalled();
		expect(analyze).not.toHaveBeenCalled();

		scheduler.dispose();
	});

	it('coalesces N rapid reports inside the debounce window into exactly one tick', async () => {
		const { reports, scheduler, run } = makeScheduler();

		dispatch(reports, 'applied');
		await vi.advanceTimersByTimeAsync(100);
		dispatch(reports, 'applied');
		await vi.advanceTimersByTimeAsync(100);
		dispatch(reports, 'partial');
		await vi.advanceTimersByTimeAsync(499);
		expect(run).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(run).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(5000);
		expect(run).toHaveBeenCalledTimes(1);

		scheduler.dispose();
	});

	it('queues exactly one rerun when reports arrive mid-tick (never two pending)', async () => {
		const reports = new EventTarget();
		const gate = deferred<Result<unknown>>();
		let runs = 0;
		const run = vi.fn(async () => {
			runs += 1;
			return runs === 1 ? gate.promise : okVoid();
		});
		const analyze = vi.fn(async () => okVoid());
		const scheduler = new RefreshScheduler({ reports, detection: { run, analyze } });

		dispatch(reports, 'applied');
		await vi.advanceTimersByTimeAsync(500);
		expect(run).toHaveBeenCalledTimes(1);

		// Two reports arrive while the first tick is still in flight.
		dispatch(reports, 'applied');
		dispatch(reports, 'partial');
		gate.resolve(okVoid());
		await vi.advanceTimersByTimeAsync(0);

		// The rerun is debounced after drain: nothing yet, then exactly one tick.
		expect(run).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(500);
		expect(run).toHaveBeenCalledTimes(2);
		expect(analyze).toHaveBeenCalledTimes(2);

		await vi.advanceTimersByTimeAsync(5000);
		expect(run).toHaveBeenCalledTimes(2);

		scheduler.dispose();
	});

	it('never fires while a write is in flight: ticks come only from post-execution reports', async () => {
		const { reports, scheduler, run } = makeScheduler();

		// A write is in flight: the executor has not returned, so no report
		// exists yet. Time passing alone must not produce a tick (P8-7).
		const write = deferred<void>();
		void write.promise;
		await vi.advanceTimersByTimeAsync(5000);
		expect(run).not.toHaveBeenCalled();

		// The write finished and the service published the report (after the
		// executor returned): now, and only now, the refresh is scheduled.
		write.resolve();
		dispatch(reports, 'applied');
		await vi.advanceTimersByTimeAsync(500);
		expect(run).toHaveBeenCalledTimes(1);

		scheduler.dispose();
	});

	it('swallows a run() rejection with a typed log line and still runs analyze()', async () => {
		const reports = new EventTarget();
		const log = vi.fn<(message: string) => void>();
		const run = vi.fn(async () => {
			throw new Error('worker died');
		});
		const analyze = vi.fn(async () => okVoid());
		const scheduler = new RefreshScheduler({
			reports,
			detection: { run, analyze },
			log: (message) => log(message),
		});

		dispatch(reports, 'applied');
		await vi.advanceTimersByTimeAsync(500);

		expect(analyze).toHaveBeenCalledTimes(1);
		expect(log).toHaveBeenCalledTimes(1);
		const line = log.mock.calls[0]?.[0] as string;
		expect(line).toContain('run');
		expect(line).toContain('vault');
		expect(line).toContain('worker died');

		scheduler.dispose();
	});

	it('logs a typed line when run() returns a typed failure instead of throwing', async () => {
		const reports = new EventTarget();
		const log = vi.fn<(message: string) => void>();
		const run = vi.fn(async () => err({ kind: 'vault' as const, message: 'index stale' }));
		const analyze = vi.fn(async () => okVoid());
		const scheduler = new RefreshScheduler({
			reports,
			detection: { run, analyze },
			log: (message) => log(message),
		});

		dispatch(reports, 'applied');
		await vi.advanceTimersByTimeAsync(500);

		expect(analyze).toHaveBeenCalledTimes(1);
		expect(log).toHaveBeenCalledTimes(1);
		const line = log.mock.calls[0]?.[0] as string;
		expect(line).toContain('run');
		expect(line).toContain('vault');
		expect(line).toContain('index stale');

		scheduler.dispose();
	});

	it('dispose() drops the pending timer and later reports are inert', async () => {
		const { reports, scheduler, run, analyze } = makeScheduler();

		dispatch(reports, 'applied');
		await vi.advanceTimersByTimeAsync(250);
		scheduler.dispose();
		await vi.advanceTimersByTimeAsync(5000);
		expect(run).not.toHaveBeenCalled();

		dispatch(reports, 'applied');
		await vi.advanceTimersByTimeAsync(5000);
		expect(run).not.toHaveBeenCalled();
		expect(analyze).not.toHaveBeenCalled();

		// Idempotent: a second dispose (register + onunload both firing) is harmless.
		expect(() => scheduler.dispose()).not.toThrow();
	});
});
