/**
 * Wave 0 automation fakes: recording doubles for the `HealerAutomationApi`
 * facade's injected collaborators (detection service, repair service, token
 * modal, notifier, hidden output adapter and clock).
 *
 * Every fake is a plain recording object over the real injected contracts, so
 * later plans prove delegation, zero second write paths and bounded failures
 * without touching a vault, a DOM modal or a timer.
 */
import type { AnalysisOptions, AnalysisReport } from '../../src/core/analysis/types';
import type { DetectionOptions, DetectionReport } from '../../src/core/detection/types';
import type {
	BatchItemInput,
	BatchItemResult,
	BatchResult,
	PreparedBatch,
} from '../../src/core/repair/batch';
import type { BatchReport, RepairError, RepairStep } from '../../src/core/repair/repairPlan';
import type { Suggestion } from '../../src/core/detection/types';
import type { Result } from '../../src/model/errors';
import type { ConfirmationToken, RepairSummary } from '../../src/ui/repairConfirmationModal';

// ---------------------------------------------------------------------------
// Detection service fake
// ---------------------------------------------------------------------------

/** Structural subset of `DetectionService` the automation facade delegates to. */
export interface DetectionLike {
	run(options?: DetectionOptions): Promise<Result<DetectionReport>>;
	analyze(options?: AnalysisOptions): Promise<Result<AnalysisReport>>;
	getLastReport(): DetectionReport | null;
}

/** Recording detection fake: call order, current report and optional failure overrides. */
export interface FakeDetection extends DetectionLike {
	readonly calls: string[];
	report: DetectionReport | null;
	analysis: AnalysisReport | null;
	/** When set, `run()` returns this Result verbatim instead of the configured report. */
	runResult: Result<DetectionReport> | null;
	/** When set, `analyze()` returns this Result verbatim instead of the configured report. */
	analyzeResult: Result<AnalysisReport> | null;
}

export interface FakeDetectionOptions {
	readonly report?: DetectionReport | null;
	readonly analysis?: AnalysisReport | null;
}

/** Creates one recording detection fake (defaults to no report yet). */
export function createFakeDetection(options: FakeDetectionOptions = {}): FakeDetection {
	const fake: FakeDetection = {
		calls: [],
		report: options.report ?? null,
		analysis: options.analysis ?? null,
		runResult: null,
		analyzeResult: null,
		getLastReport(): DetectionReport | null {
			fake.calls.push('getLastReport');
			return fake.report;
		},
		run(): Promise<Result<DetectionReport>> {
			fake.calls.push('run');
			if (fake.runResult !== null) return Promise.resolve(fake.runResult);
			if (fake.report === null) {
				return Promise.resolve({
					ok: false,
					error: { kind: 'vault', message: 'fake detection: no report configured' },
				});
			}
			return Promise.resolve({ ok: true, value: fake.report });
		},
		analyze(): Promise<Result<AnalysisReport>> {
			fake.calls.push('analyze');
			if (fake.analyzeResult !== null) return Promise.resolve(fake.analyzeResult);
			if (fake.analysis === null) {
				return Promise.resolve({
					ok: false,
					error: { kind: 'vault', message: 'fake analysis: no analysis configured' },
				});
			}
			return Promise.resolve({ ok: true, value: fake.analysis });
		},
	};
	return fake;
}

// ---------------------------------------------------------------------------
// Repair service fake
// ---------------------------------------------------------------------------

/** Structural subset of `RepairService` the automation facade delegates to. */
export interface RepairLike {
	prepareBatch(inputs: readonly (BatchItemInput | Suggestion)[]): Promise<PreparedBatch>;
	executeBatch(
		prepared: PreparedBatch,
		token?: ConfirmationToken,
	): Promise<Result<BatchResult, RepairError>>;
	undoBatch(batchId: string): Promise<Result<BatchReport, RepairError>>;
}

/** Recording repair fake: call order, prepared inputs, executed pairs and undone ids. */
export interface FakeRepair extends RepairLike {
	readonly calls: string[];
	readonly preparedInputs: Array<readonly (BatchItemInput | Suggestion)[]>;
	readonly executed: Array<{ readonly prepared: PreparedBatch; readonly token?: ConfirmationToken }>;
	readonly undone: string[];
}

export interface FakeRepairOptions {
	readonly prepare?: (
		inputs: readonly (BatchItemInput | Suggestion)[],
	) => PreparedBatch | Promise<PreparedBatch>;
	readonly prepared?: PreparedBatch;
	readonly execute?: (
		prepared: PreparedBatch,
		token?: ConfirmationToken,
	) => Result<BatchResult, RepairError> | Promise<Result<BatchResult, RepairError>>;
	readonly executeResult?: Result<BatchResult, RepairError>;
	readonly undo?: (
		batchId: string,
	) => Result<BatchReport, RepairError> | Promise<Result<BatchReport, RepairError>>;
	readonly undoResult?: Result<BatchReport, RepairError>;
}

/** Creates one recording repair fake. */
export function createFakeRepair(options: FakeRepairOptions = {}): FakeRepair {
	const fake: FakeRepair = {
		calls: [],
		preparedInputs: [],
		executed: [],
		undone: [],
		prepareBatch(inputs: readonly (BatchItemInput | Suggestion)[]): Promise<PreparedBatch> {
			fake.calls.push('prepareBatch');
			fake.preparedInputs.push(inputs);
			if (options.prepare !== undefined) {
				return Promise.resolve(options.prepare(inputs));
			}
			if (options.prepared !== undefined) {
				return Promise.resolve(options.prepared);
			}
			return Promise.reject(new Error('fake repair: prepareBatch is not configured'));
		},
		executeBatch(
			prepared: PreparedBatch,
			token?: ConfirmationToken,
		): Promise<Result<BatchResult, RepairError>> {
			fake.calls.push('executeBatch');
			fake.executed.push(token === undefined ? { prepared } : { prepared, token });
			if (options.execute !== undefined) {
				return Promise.resolve(options.execute(prepared, token));
			}
			if (options.executeResult !== undefined) {
				return Promise.resolve(options.executeResult);
			}
			return Promise.resolve({
				ok: false,
				error: {
					kind: 'not_applied',
					batchId: prepared.plan.batchId,
					message: 'fake repair: executeBatch is not configured',
				},
			});
		},
		undoBatch(batchId: string): Promise<Result<BatchReport, RepairError>> {
			fake.calls.push('undoBatch');
			fake.undone.push(batchId);
			if (options.undo !== undefined) {
				return Promise.resolve(options.undo(batchId));
			}
			if (options.undoResult !== undefined) {
				return Promise.resolve(options.undoResult);
			}
			return Promise.resolve({
				ok: false,
				error: {
					kind: 'not_applied',
					batchId,
					message: 'fake repair: undoBatch is not configured',
				},
			});
		},
	};
	return fake;
}

/** Builds a minimal plain PreparedBatch stub for facade/URI tests to hand back. */
export function createPreparedBatchStub(
	options: {
		readonly planId?: string;
		readonly batchId?: string;
		readonly requiresConfirmation?: boolean;
		readonly items?: readonly BatchItemResult[];
		readonly steps?: readonly RepairStep[];
	} = {},
): PreparedBatch {
	const batchId = options.batchId ?? 'batch-fake';
	return {
		plan: {
			id: options.planId ?? 'plan-fake',
			batchId,
			reason: { suggestionKind: 'add-reciprocal', destructive: false },
			steps: options.steps === undefined ? [] : [...options.steps],
		},
		items: options.items === undefined ? [] : [...options.items],
		requiresConfirmation: options.requiresConfirmation ?? false,
	};
}

// ---------------------------------------------------------------------------
// Token modal, notifier, output adapter and clock fakes
// ---------------------------------------------------------------------------

/** Fake confirmation modal: records every summary it was asked to confirm. */
export interface FakeTokenModal {
	readonly opened: RepairSummary[];
	answer: ConfirmationToken | null;
	confirm(summary: RepairSummary): Promise<ConfirmationToken | null>;
}

/** Creates one fake token modal that always answers with `answer`. */
export function createFakeTokenModal(answer: ConfirmationToken | null = null): FakeTokenModal {
	const modal: FakeTokenModal = {
		opened: [],
		answer,
		confirm(summary: RepairSummary): Promise<ConfirmationToken | null> {
			modal.opened.push(summary);
			return Promise.resolve(modal.answer);
		},
	};
	return modal;
}

/** Recording notifier matching the plugin's `notify(message)` seam. */
export interface FakeNotifier {
	readonly messages: string[];
	notify(message: string): void;
}

/** Creates one recording notifier. */
export function createFakeNotifier(): FakeNotifier {
	const messages: string[] = [];
	return {
		messages,
		notify: (message: string) => {
			messages.push(message);
		},
	};
}

/** One recorded call on the hidden output adapter. */
export interface FakeOutputAdapterCall {
	readonly method: 'exists' | 'mkdir' | 'write';
	readonly path: string;
	readonly data?: string;
}

/** Recording output adapter over the DataAdapter subset the JSON writer uses. */
export interface FakeOutputAdapter {
	readonly calls: FakeOutputAdapterCall[];
	readonly files: Map<string, string>;
	readonly folders: Set<string>;
	exists(path: string): Promise<boolean>;
	mkdir(path: string): Promise<void>;
	write(path: string, data: string): Promise<void>;
}

/** Creates one recording output adapter seeded with optional existing files. */
export function createFakeOutputAdapter(
	initialFiles: Readonly<Record<string, string>> = {},
): FakeOutputAdapter {
	const calls: FakeOutputAdapterCall[] = [];
	const files = new Map<string, string>(Object.entries(initialFiles));
	const folders = new Set<string>();
	const adapter: FakeOutputAdapter = {
		calls,
		files,
		folders,
		exists(path: string): Promise<boolean> {
			calls.push({ method: 'exists', path });
			return Promise.resolve(files.has(path) || folders.has(path));
		},
		mkdir(path: string): Promise<void> {
			calls.push({ method: 'mkdir', path });
			folders.add(path);
			return Promise.resolve();
		},
		write(path: string, data: string): Promise<void> {
			calls.push({ method: 'write', path, data });
			// Model a real DataAdapter: a write fails when the parent folder is absent.
			const parent = path.split('/').slice(0, -1).join('/');
			if (parent !== '' && !folders.has(parent)) {
				return Promise.reject(new Error(`Parent folder does not exist: ${parent}`));
			}
			files.set(path, data);
			return Promise.resolve();
		},
	};
	return adapter;
}

/** Controllable clock for deterministic facade, URI and breaker tests. */
export interface FakeClock {
	now(): number;
	advance(ms: number): void;
	set(value: number): void;
}

/** Creates one controllable epoch-ms clock starting at `start`. */
export function createFakeClock(start = 0): FakeClock {
	let current = start;
	return {
		now: () => current,
		advance: (ms: number) => {
			current += ms;
		},
		set: (value: number) => {
			current = value;
		},
	};
}
