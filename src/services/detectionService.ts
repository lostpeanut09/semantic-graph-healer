/**
 * Main-thread detection orchestration: awaits a settled index, keeps the
 * worker's note facts current in bounded batches, runs the detect pass, merges
 * the canvas findings and publishes the canonical report.
 *
 * It only reads the vault and the index state and never writes to either
 * (T-05-19); the published report carries sanitized facts and file paths, never
 * file contents (T-05-20).
 */
import { detectCanvasBlackHoles } from '../core/detection/canvas';
import { canonicalFindings } from '../core/detection/report';
import type { DetectionOptions, DetectionReport } from '../core/detection/types';
import type { AnalysisOptions, AnalysisReport } from '../core/analysis/types';
import type { IndexState } from '../core/index/indexState';
import { err, ok, toGraphError, type Result } from '../model/errors';
import type { NoteFacts } from '../model/noteFacts';
import type { CanvasSource } from '../ports/canvasSource';
import type { GraphRunner } from '../ports/graphEngine';
import type { IMetadataSource } from '../ports/metadataSource';

/** Workspace event carrying the latest {@link DetectionReport}. */
export const DETECTION_REPORT_EVENT = 'sgh:detection-report';

/** Event carrying the latest {@link AnalysisReport} from a successful analysis pass. */
export const ANALYSIS_REPORT_EVENT = 'sgh:analysis-report';

/** Facts per applyFacts message: the same bounded batch the edge deltas use (Pitfall 12). */
const DEFAULT_FACTS_BATCH_SIZE = 500;

/** Every collaborator the service needs; all injectable so tests use the real implementations. */
export interface DetectionServiceDeps {
	runner: GraphRunner;
	source: IMetadataSource;
	canvas: CanvasSource;
	index: {
		whenIdle(): Promise<void>;
		getIndexState(): IndexState;
		/** Holds index passes for `work` when the service can; simple fakes omit it (WR-05). */
		runExclusive?<T>(work: () => Promise<T>): Promise<T>;
		/** Paths invalidated since the last drain; simple fakes omit it (WR-01). */
		drainChangedPaths?(): string[];
	};
	files: () => readonly string[];
	batchSize?: number;
	now?: () => number;
}

/**
 * Runs one detection pass end-to-end and keeps the last report for pull
 * consumers. Facts are sent once per path and re-sent only when the index
 * invalidated it, so an edit, rename or create reaches the detectors without
 * re-cloning the vault into the worker (T-05-21, WR-01).
 */
export class DetectionService extends EventTarget {
	private lastReport: DetectionReport | null = null;
	/** The most recent successful analysis report, or null before the first pass. */
	private lastAnalysisReport: AnalysisReport | null = null;
	/** Paths whose facts the worker already holds: only missing or changed ones are sent. */
	private readonly factsLoaded = new Set<string>();

	constructor(private readonly deps: DetectionServiceDeps) {
		super();
	}

	/** The most recent successful report, or null before the first run. */
	getLastReport(): DetectionReport | null {
		return this.lastReport;
	}

	/** The most recent successful analysis report, or null before the first pass. */
	getLastAnalysisReport(): AnalysisReport | null {
		return this.lastAnalysisReport;
	}

	/**
	 * Index idles -> facts (missing or invalidated, batched) -> detect with the
	 * index stamps -> canvas merge -> canonical findings -> publish. Every
	 * failure returns the runner's typed error instead of throwing.
	 */
	async run(options?: DetectionOptions): Promise<Result<DetectionReport>> {
		// Never describe a half-indexed graph (Pitfall 11).
		await this.deps.index.whenIdle();
		const backfilled = await this.backfillFacts();
		if (!backfilled.ok) return backfilled;
		// The index stamps make the freshness axis measure real index recency (DET-16).
		const indexState = this.deps.index.getIndexState();
		const detect = () =>
			this.deps.runner.detect({
				...options,
				now: this.deps.now?.() ?? Date.now(),
				analyzedAt: indexState.analyzedAt,
				lastMetadataEventAt: indexState.lastMetadataEventAt,
			});
		// Re-check right before detecting, and hold the index chain when the service
		// can: a pass starting during the facts backfill would otherwise be read
		// half-applied (WR-05).
		await this.deps.index.whenIdle();
		const detected = this.deps.index.runExclusive
			? await this.deps.index.runExclusive(detect)
			: await detect();
		if (!detected.ok) return detected;
		let canvasRead: Awaited<ReturnType<CanvasSource['readAll']>>;
		let canvasResult: ReturnType<typeof detectCanvasBlackHoles>;
		try {
			canvasRead = await this.deps.canvas.readAll();
			canvasResult = detectCanvasBlackHoles(canvasRead.canvases);
		} catch (cause) {
			// A canvas read is vault I/O and can reject: it still leaves as a typed error.
			return err(toGraphError(cause));
		}
		const finalReport: DetectionReport = {
			...detected.value,
			findings: canonicalFindings([...detected.value.findings, ...canvasResult.findings]),
			canvas: {
				canvases: canvasRead.canvases.length,
				parsed: canvasResult.parsed,
				skipped: canvasRead.skipped,
				danglingEdges: canvasResult.danglingEdges,
				findings: canvasResult.findings,
			},
		};
		this.lastReport = finalReport;
		this.dispatchEvent(new CustomEvent(DETECTION_REPORT_EVENT, { detail: finalReport }));
		return ok(finalReport);
	}

	/**
	 * Index idles, facts are backfilled exactly as {@link run} does (analysis
	 * consumes folder depth, centrality and MOC titles from them), then one whole
	 * analysis pass runs - exclusively when the index provides the hook - and
	 * returns its typed Result. Same route as {@link run}, without the canvas
	 * merge: the analysis report is the worker's own output.
	 */
	async analyze(options?: AnalysisOptions): Promise<Result<AnalysisReport>> {
		await this.deps.index.whenIdle();
		const backfilled = await this.backfillFacts();
		if (!backfilled.ok) return backfilled;
		const analyze = () => this.deps.runner.analyze(options);
		// Re-check right before analyzing, and hold the index chain when the
		// service can: a pass starting during the facts backfill would otherwise
		// be read half-applied (WR-05) - the same contract as run().
		await this.deps.index.whenIdle();
		const analyzed = this.deps.index.runExclusive
			? await this.deps.index.runExclusive(analyze)
			: await analyze();
		// Publish only a successful pass: a failed one keeps the last report intact.
		if (!analyzed.ok) return analyzed;
		this.lastAnalysisReport = analyzed.value;
		this.dispatchEvent(new CustomEvent(ANALYSIS_REPORT_EVENT, { detail: analyzed.value }));
		return analyzed;
	}

	/**
	 * Sends facts for paths the worker does not hold yet and for paths the index
	 * invalidated since the last run, in bounded batches (Pitfall 12). A failed
	 * batch leaves its paths unloaded, so the next run retries them.
	 */
	private async backfillFacts(): Promise<Result<void>> {
		const files = this.deps.files();
		for (const path of this.deps.index.drainChangedPaths?.() ?? []) {
			this.factsLoaded.delete(path);
		}
		const toLoad = files.filter((path) => !this.factsLoaded.has(path));
		const batchSize = this.deps.batchSize ?? DEFAULT_FACTS_BATCH_SIZE;
		for (let start = 0; start < toLoad.length; start += batchSize) {
			const loaded: { path: string; facts: NoteFacts }[] = [];
			for (const path of toLoad.slice(start, start + batchSize)) {
				const result = this.deps.source.factsForPath(path);
				if (result.ok) loaded.push({ path, facts: result.value });
			}
			if (loaded.length === 0) continue;
			const applied = await this.deps.runner.applyFacts(loaded.map((entry) => entry.facts));
			if (!applied.ok) return applied;
			for (const entry of loaded) this.factsLoaded.add(entry.path);
		}
		return ok(undefined);
	}
}
