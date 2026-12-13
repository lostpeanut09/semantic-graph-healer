/**
 * Main-thread detection orchestration: awaits a settled index, backfills the
 * worker's note facts once in bounded batches, runs the detect pass, merges the
 * canvas findings and publishes the canonical report.
 */
import type { DetectionOptions, DetectionReport } from '../core/detection/types';
import type { IndexState } from '../core/index/indexState';
import { err, type Result } from '../model/errors';
import type { CanvasSource } from '../ports/canvasSource';
import type { GraphRunner } from '../ports/graphEngine';
import type { IMetadataSource } from '../ports/metadataSource';

/** Workspace event carrying the latest {@link DetectionReport}. */
export const DETECTION_REPORT_EVENT = 'sgh:detection-report';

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
 * RED stub: the class exists so the pipeline test can import it, but it neither
 * backfills facts nor detects - `run` reports a failure, so the test fails on
 * its planned `result.ok` assertion rather than on a load error.
 */
export class DetectionService extends EventTarget {
	constructor(private readonly deps: DetectionServiceDeps) {
		super();
	}

	async run(options?: DetectionOptions): Promise<Result<DetectionReport>> {
		void this.deps;
		void options;
		return err({ kind: 'vault', message: 'detection not implemented' });
	}

	getLastReport(): DetectionReport | null {
		return null;
	}
}
