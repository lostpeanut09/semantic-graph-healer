/**
 * Baseline report-pair harness for the absence-path proofs: runs the real
 * `DetectionService.run()` then `.analyze()` over `MOCK_VAULT_FILES` for an
 * injected metadata source, returning both plain reports.
 *
 * The Wave 0 absence tests compare this pair against a no-integration baseline
 * byte-for-byte (`baselineReportPair()`), proving an absent, broken or hostile
 * optional integration never changes core detection or analysis.
 */
import type { App } from 'obsidian';
import { NativeCanvasSource } from '../../src/adapters/nativeCanvasSource';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import type { AnalysisReport } from '../../src/core/analysis/types';
import type { DetectionReport } from '../../src/core/detection/types';
import { initialIndexState } from '../../src/core/index/indexState';
import { InlineGraphRunner } from '../../src/core/index/inlineGraphRunner';
import type { TypedEdge } from '../../src/model/graph';
import type { IMetadataSource } from '../../src/ports/metadataSource';
import { DetectionService } from '../../src/services/detectionService';
import { createConfiguredApp } from '../conftest';
import { MOCK_VAULT_FILES } from '../fixtures/mockVault';

/** The default fixed clock the harness injects so reports are deterministic. */
export const HARNESS_NOW = Date.parse('2026-12-17T12:00:00.000Z');

/** A fixed analysis age for the index stamps, matching the pipeline fixture. */
const ANALYZED_AGE_MS = 45 * 86_400_000;

/** One detection/analysis report pair from a single pipeline run. */
export interface ReportPair {
	readonly detection: DetectionReport;
	readonly analysis: AnalysisReport;
}

export interface ReportPairOptions {
	readonly now?: number;
}

async function runPairWithApp(
	app: App,
	source: IMetadataSource,
	options: ReportPairOptions,
): Promise<ReportPair> {
	const now = options.now ?? HARNESS_NOW;
	const runner = new InlineGraphRunner();
	const markdown = app.vault.getMarkdownFiles().map((file) => file.path);
	const upserts: Array<{ path: string; edges: TypedEdge[] }> = [];
	for (const path of markdown) {
		const edges = source.edgesForPath(path);
		if (!edges.ok) {
			throw new Error(`absence harness: edgesForPath(${path}) failed (${edges.error.kind})`);
		}
		upserts.push({ path, edges: edges.value });
	}
	const applied = await runner.applyDelta({ upserts, deletes: [] });
	if (!applied.ok) {
		throw new Error(`absence harness: applyDelta failed (${applied.error.kind})`);
	}
	const detection = new DetectionService({
		runner,
		source,
		canvas: new NativeCanvasSource(app),
		index: {
			whenIdle: () => Promise.resolve(),
			getIndexState: () => ({
				...initialIndexState(),
				analyzedAt: now - ANALYZED_AGE_MS,
			}),
		},
		files: () => markdown,
		now: () => now,
	});
	const detected = await detection.run();
	if (!detected.ok) {
		throw new Error(`absence harness: detection failed (${detected.error.kind})`);
	}
	const analyzed = await detection.analyze({ now });
	if (!analyzed.ok) {
		throw new Error(`absence harness: analysis failed (${analyzed.error.kind})`);
	}
	return { detection: detected.value, analysis: analyzed.value };
}

/**
 * Runs the real detection and analysis passes over a fresh configured app built
 * from `MOCK_VAULT_FILES`, indexing edges from the supplied source into one
 * fresh inline runner. Throws only when a pass itself fails (a harness bug on
 * the baseline vault, never an integration outcome).
 */
export function runReportPair(
	source: IMetadataSource,
	options: ReportPairOptions = {},
): Promise<ReportPair> {
	const app = createConfiguredApp(MOCK_VAULT_FILES);
	return runPairWithApp(app, source, options);
}

/**
 * The no-integration baseline: a fresh app, `NativeMetadataSource` over it and
 * the same real detection + analysis pipeline as {@link runReportPair}.
 */
export function baselineReportPair(now?: number): Promise<ReportPair> {
	const app = createConfiguredApp(MOCK_VAULT_FILES);
	const source = new NativeMetadataSource(app);
	return runPairWithApp(app, source, now === undefined ? {} : { now });
}
