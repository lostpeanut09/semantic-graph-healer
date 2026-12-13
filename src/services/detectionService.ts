/**
 * Main-thread detection orchestration: awaits a settled index, backfills the
 * worker's note facts once in bounded batches, runs the detect pass, merges the
 * canvas findings and publishes the canonical report.
 *
 * It only reads the vault and the index state and never writes to either
 * (T-05-19); the published report carries sanitized facts and file paths, never
 * file contents (T-05-20).
 */
import { detectCanvasBlackHoles } from '../core/detection/canvas';
import { canonicalFindings } from '../core/detection/report';
import type { DetectionOptions, DetectionReport } from '../core/detection/types';
import type { IndexState } from '../core/index/indexState';
import { ok, type Result } from '../model/errors';
import type { CanvasSource } from '../ports/canvasSource';
import type { GraphRunner } from '../ports/graphEngine';
import type { IMetadataSource } from '../ports/metadataSource';

/** Workspace event carrying the latest {@link DetectionReport}. */
export const DETECTION_REPORT_EVENT = 'sgh:detection-report';

/** Facts per applyFacts message: the same bounded batch the edge deltas use (Pitfall 12). */
const DEFAULT_FACTS_BATCH_SIZE = 500;

/** Every collaborator the service needs; all injectable so tests use the real implementations. */
export interface DetectionServiceDeps {
	runner: GraphRunner;
	source: IMetadataSource;
	canvas: CanvasSource;
	index: { whenIdle(): Promise<void>; getIndexState(): IndexState };
	files: () => readonly string[];
	batchSize?: number;
	now?: () => number;
}

/**
 * Runs one detection pass end-to-end and keeps the last report for pull
 * consumers. Facts are backfilled once per lifetime: repeated runs reuse them
 * instead of re-cloning the vault into the worker (T-05-21).
 */
export class DetectionService extends EventTarget {
	private lastReport: DetectionReport | null = null;
	private factsLoaded = false;

	constructor(private readonly deps: DetectionServiceDeps) {
		super();
	}

	/** The most recent successful report, or null before the first run. */
	getLastReport(): DetectionReport | null {
		return this.lastReport;
	}

	/**
	 * Index idles -> facts (once, batched) -> detect with the index stamps ->
	 * canvas merge -> canonical findings -> publish. Every failure returns the
	 * runner's typed error instead of throwing.
	 */
	async run(options?: DetectionOptions): Promise<Result<DetectionReport>> {
		// Never describe a half-indexed graph (Pitfall 11).
		await this.deps.index.whenIdle();
		if (!this.factsLoaded) {
			const files = this.deps.files();
			const batchSize = this.deps.batchSize ?? DEFAULT_FACTS_BATCH_SIZE;
			for (let start = 0; start < files.length; start += batchSize) {
				const facts = [];
				for (const path of files.slice(start, start + batchSize)) {
					const result = this.deps.source.factsForPath(path);
					if (result.ok) facts.push(result.value);
				}
				const applied = await this.deps.runner.applyFacts(facts);
				// A failed batch leaves the facts unloaded, so the next run retries the backfill.
				if (!applied.ok) return applied;
			}
			this.factsLoaded = true;
		}
		// The index stamps make the freshness axis measure real index recency (DET-16).
		const indexState = this.deps.index.getIndexState();
		const detected = await this.deps.runner.detect({
			...options,
			now: this.deps.now?.() ?? Date.now(),
			analyzedAt: indexState.analyzedAt,
			lastMetadataEventAt: indexState.lastMetadataEventAt,
		});
		if (!detected.ok) return detected;
		const canvasRead = await this.deps.canvas.readAll();
		const canvasResult = detectCanvasBlackHoles(canvasRead.canvases);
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
}
