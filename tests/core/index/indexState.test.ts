import { describe, expect, expectTypeOf, it } from 'vitest';
import type { PersistenceStatus } from '../../../src/infra/indexedDbIndex';
import {
	INDEX_PROGRESS_EVENT,
	INDEX_STATE_EVENT,
	formatIndexStatus,
	initialIndexState,
	shouldNotifyWorkerMode,
	workerModeFor,
	type IndexState,
	type PersistenceState,
} from '../../../src/core/index/indexState';
import { SMALL_VAULT_CUTOFF } from '../../../src/core/index/thresholds';

const state = (overrides: Partial<IndexState> = {}): IndexState => ({ ...initialIndexState(), ...overrides });
/** A local timestamp at HH:MM on a fixed day, so the formatted time is timezone-independent. */
const at = (hours: number, minutes: number): number => new Date(2026, 11, 12, hours, minutes).getTime();

describe('initialIndexState', () => {
	it('starts never-analyzed with zeroed counters and no progress', () => {
		expect(initialIndexState()).toEqual({
			analyzedAt: null,
			lastMetadataEventAt: null,
			changesSince: 0,
			prunedCount: 0,
			persistence: 'active',
			workerMode: 'inline',
			progress: { processed: 0, total: 0 },
		});
	});

	it('carries only state fields - no note content or secrets', () => {
		expect(Object.keys(initialIndexState()).sort()).toEqual([
			'analyzedAt',
			'changesSince',
			'lastMetadataEventAt',
			'persistence',
			'progress',
			'prunedCount',
			'workerMode',
		]);
	});
});

describe('event names', () => {
	it('pins the workspace event names', () => {
		expect(INDEX_STATE_EVENT).toBe('sgh:index-state');
		expect(INDEX_PROGRESS_EVENT).toBe('sgh:index-progress');
	});
});

describe('workerModeFor', () => {
	it('routes at the default cutoff: 1999 inline, 2000 worker', () => {
		expect(workerModeFor(1999)).toBe('inline');
		expect(workerModeFor(2000)).toBe('worker');
		expect(workerModeFor(SMALL_VAULT_CUTOFF)).toBe('worker');
	});

	it('honours a custom threshold', () => {
		expect(workerModeFor(99, 100)).toBe('inline');
		expect(workerModeFor(100, 100)).toBe('worker');
	});
});

describe('shouldNotifyWorkerMode', () => {
	it('fires only for the worker mode that was not notified yet', () => {
		expect(shouldNotifyWorkerMode(state({ workerMode: 'worker' }), false)).toBe(true);
		expect(shouldNotifyWorkerMode(state({ workerMode: 'worker' }), true)).toBe(false);
		expect(shouldNotifyWorkerMode(state({ workerMode: 'inline' }), false)).toBe(false);
		expect(shouldNotifyWorkerMode(state({ workerMode: 'inline' }), true)).toBe(false);
	});
});

describe('formatIndexStatus', () => {
	it('reports a never-analyzed index explicitly', () => {
		expect(formatIndexStatus(initialIndexState())).toBe('Index not analyzed yet');
	});

	it('formats an analyzed pass with a zero-padded local time and change count', () => {
		const status = formatIndexStatus(state({ analyzedAt: at(9, 5), changesSince: 3 }));
		expect(status).toBe('analyzed at 09:05, 3 changes since');
		expect(status).toMatch(/^analyzed at \d{2}:\d{2}, \d+ changes since$/);
	});

	it('appends the prune count when notes were pruned', () => {
		expect(formatIndexStatus(state({ analyzedAt: at(23, 59), changesSince: 4, prunedCount: 3 }))).toBe(
			'analyzed at 23:59, 4 changes since, 3 pruned',
		);
	});

	it('marks persistence that is not active', () => {
		expect(formatIndexStatus(state({ analyzedAt: at(0, 0), persistence: 'disabled' }))).toBe(
			'analyzed at 00:00, 0 changes since (persistence disabled)',
		);
		expect(formatIndexStatus(state({ analyzedAt: at(0, 0), persistence: 'unavailable' }))).toContain(
			'(persistence disabled)',
		);
	});
});

describe('PersistenceState', () => {
	it('mirrors the IndexedDB PersistenceStatus vocabulary', () => {
		expectTypeOf<PersistenceState>().toEqualTypeOf<PersistenceStatus>();
	});
});
