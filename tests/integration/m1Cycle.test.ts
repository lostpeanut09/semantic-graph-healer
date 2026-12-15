import { describe, expect, it, vi } from 'vitest';
import { NativeCanvasSource } from '../../src/adapters/nativeCanvasSource';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import { InlineGraphRunner } from '../../src/core/index/inlineGraphRunner';
import { initialIndexState } from '../../src/core/index/indexState';
import { DEFAULT_REPAIR_CONSTANTS } from '../../src/core/repair/constants';
import { RepairExecutor } from '../../src/core/repair/executor';
import { adjust, type LearnedWeights } from '../../src/core/repair/learning';
import { DEFAULT_TAG_PROPAGATION, planForSuggestion } from '../../src/core/repair/planner';
import type { Finding } from '../../src/core/detection/types';
import type { DetectionReport } from '../../src/core/detection/types';
import { SerialQueue } from '../../src/infra/serialQueue';
import { ok } from '../../src/model/errors';
import { DETECTION_REPORT_EVENT, DetectionService } from '../../src/services/detectionService';
import {
	BATCH_PROGRESS_EVENT,
	InMemoryMemento,
	RepairService,
	SessionHistory,
	type BatchProgressDetail,
	type RepairPlannerFn,
} from '../../src/services/repairService';
import { RefreshScheduler } from '../../src/services/refreshScheduler';
import type { ConfirmationToken } from '../../src/ui/repairConfirmationModal';
import { createRepairVault, type RepairVaultFixture } from '../fixtures/repairVault';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawGenerator from '../../scripts/generate-mock-vault.mjs';

/**
 * m1Cycle.test.ts - the headless M1 gate: the SMALL seeded mock vault (built
 * in memory by scripts/generate-mock-vault.mjs, whose manifest pins the cycle,
 * sinks and tag parents) flows through the REAL DetectionService, RepairService
 * and RepairExecutor over the instrumented repairVault fixture. No service
 * mocks on the write path; assertions are on file bytes, memento states and
 * the batch item-state projection (T-08-14: a silently unwritten item reported
 * as applied fails loudly here). The real-Obsidian-window leg is the human
 * end-of-phase checklist in 08-M1-UAT.md - no Obsidian CLI automation gates M1
 * (OQ-4: the CLI needs a running app).
 */

interface GeneratorManifest {
	counts: Record<string, number>;
	pinnedTagParents: { parent: string; tag: string; children: string[]; missingChildren: string[] }[];
}
type Generator = {
	buildMockVault: (options?: { seed?: number; profile?: string }) => {
		files: Map<string, string>;
		manifest: GeneratorManifest;
	};
};
const generator = rawGenerator as unknown as Generator;

const NOW = Date.parse('2026-12-15T12:00:00.000Z');
const MOC_TITLE = 'MOC - astronomy';
const MOC_FILE = `${MOC_TITLE}.md`;

interface Harness {
	fixture: RepairVaultFixture;
	source: NativeMetadataSource;
	runner: InlineGraphRunner;
	detection: DetectionService;
	service: RepairService;
	memento: InMemoryMemento;
	history: SessionHistory;
	manifest: GeneratorManifest;
	weights: () => LearnedWeights;
	indexVault: () => Promise<void>;
	reindexPaths: (paths: readonly string[]) => Promise<void>;
	detect: () => Promise<DetectionReport>;
}

function createHarness(): Harness {
	const built = generator.buildMockVault({ seed: 42, profile: 'small' });
	const fixture = createRepairVault({ files: Object.fromEntries(built.files) });
	const source = new NativeMetadataSource(fixture.app);
	const runner = new InlineGraphRunner();
	const changed: string[] = [];
	const detection = new DetectionService({
		runner,
		source,
		canvas: new NativeCanvasSource(fixture.app),
		index: {
			whenIdle: async () => undefined,
			getIndexState: () => ({ ...initialIndexState(), analyzedAt: NOW }),
			drainChangedPaths: () => changed.splice(0),
			runExclusive: <T>(work: () => Promise<T>): Promise<T> => work(),
		},
		files: () => fixture.app.vault.getMarkdownFiles().map((file) => file.path),
		now: () => NOW,
	});
	const memento = new InMemoryMemento();
	const history = new SessionHistory();
	const logs: string[] = [];
	const executor = new RepairExecutor({
		queue: new SerialQueue(),
		memento,
		history,
		vault: fixture.vault,
		now: () => NOW,
		log: (message) => logs.push(message),
	});
	let learned: LearnedWeights = {};
	const edges = (path: string) => {
		const result = source.edgesForPath(path);
		return result.ok ? result.value : [];
	};
	// The production planner closure (main.ts setupRepairPipeline), mirrored:
	// fresh snapshot facts per plan call, live tag settings, exact exists probe.
	const planner: RepairPlannerFn = (suggestion, deps) => {
		const tagSettings = deps.tagSettings?.();
		return planForSuggestion(suggestion, {}, {
			edges: deps.edges,
			constants: DEFAULT_REPAIR_CONSTANTS,
			exists: (path) => fixture.app.vault.getFileByPath(path) !== null,
			...(deps.snapshot === undefined
				? {}
				: {
						notes: deps.snapshot.notes,
						communities: deps.snapshot.communities,
						centrality: deps.snapshot.centrality,
					}),
			...(tagSettings === undefined
				? {}
				: { tagThreshold: tagSettings.threshold, tagExclusions: [...tagSettings.exclusions] }),
		});
	};
	const service = new RepairService({
		executor,
		planner,
		memento,
		history,
		ignore: { add: async () => undefined, has: () => false },
		edges,
		index: { whenIdle: async () => undefined },
		files: () => fixture.app.vault.getMarkdownFiles().map((file) => file.path),
		now: () => NOW,
		log: (message) => logs.push(message),
		learning: {
			weights: () => ({ ...learned }),
			record: async (kind, direction) => {
				learned = adjust(kind, direction, learned);
			},
		},
		plannerSnapshot: () => {
			const report = detection.getLastReport();
			if (report === null) return undefined;
			const notes = new Map();
			for (const file of fixture.app.vault.getMarkdownFiles()) {
				const facts = source.factsForPath(file.path);
				if (facts.ok) notes.set(file.path, facts.value);
			}
			const communities = new Map<string, number>();
			const centrality = new Map<string, number>();
			for (const record of report.metrics) {
				centrality.set(record.path, record.degree);
				if (record.community !== null) communities.set(record.path, record.community);
			}
			return { notes, communities, centrality };
		},
		tagSettings: () => ({
			threshold: DEFAULT_TAG_PROPAGATION.threshold,
			exclusions: [...DEFAULT_TAG_PROPAGATION.exclusions],
		}),
	});

	const upsertFor = (path: string) => {
		const result = source.edgesForPath(path);
		return result.ok ? { path, edges: result.value } : null;
	};
	const indexVault = async (): Promise<void> => {
		const paths = fixture.app.vault.getMarkdownFiles().map((file) => file.path);
		const upserts = paths.map(upsertFor).filter((entry) => entry !== null);
		await runner.applyDelta({ upserts, deletes: [] });
	};
	const reindexPaths = async (paths: readonly string[]): Promise<void> => {
		const upserts: { path: string; edges: ReturnType<typeof upsertFor> extends { edges: infer E } | null ? E : never }[] = [];
		const deletes: string[] = [];
		for (const path of paths) {
			changed.push(path);
			if (fixture.app.vault.getFileByPath(path) === null) {
				deletes.push(path);
				continue;
			}
			const entry = upsertFor(path);
			if (entry !== null) upserts.push(entry);
		}
		await runner.applyDelta({ upserts, deletes });
	};
	const detect = async (): Promise<DetectionReport> => {
		const result = await detection.run();
		if (!result.ok) throw new Error(`detection failed (${result.error.kind})`);
		return result.value;
	};
	return {
		fixture,
		source,
		runner,
		detection,
		service,
		memento,
		history,
		manifest: built.manifest,
		weights: () => ({ ...learned }),
		indexVault,
		reindexPaths,
		detect,
	};
}

/** The astronomy topic members, in vault order: the create-moc suggestion's members. */
function mocMembers(harness: Harness): string[] {
	return harness.fixture.app.vault
		.getMarkdownFiles()
		.map((file) => file.path)
		.filter((path) => path.startsWith('notes/astronomy/'))
		.sort()
		.slice(0, 5);
}

/**
 * An analysis-style create-moc input: the Phase 06 MocSuggestion carries a
 * score, and the batch gate reads finding confidence for this kind (the
 * batch.test.ts inputFor precedent). The suggestion payload itself is the
 * pinned {community, title, members} shape over real seeded members.
 */
function mocInput(harness: Harness) {
	const members = mocMembers(harness);
	const suggestion = {
		kind: 'create-moc' as const,
		payload: { community: 0, title: MOC_TITLE, members },
	};
	const finding: Finding = {
		id: 'm1-analysis-moc-astronomy',
		kind: 'moc-saturation',
		confidence: 0.95,
		notes: members,
		explanation: 'analysis MOC suggestion over the seeded astronomy cluster',
		suggestion,
	};
	return { suggestion, finding, members };
}

function expectedMocContent(members: readonly string[]): string {
	const lines = members.map((member) => `- [[${member.replace(/\.md$/, '')}]]`);
	return `# ${MOC_TITLE}\n${lines.join('\n')}\n`;
}

function tagFindingFor(report: DetectionReport, parent: string, tag: string): Finding {
	const found = report.findings.find(
		(finding) =>
			finding.kind === 'tag-propagation' &&
			finding.suggestion.kind === 'propagate-tags' &&
			finding.suggestion.payload['parent'] === parent &&
			finding.suggestion.payload['tag'] === tag,
	);
	if (found === undefined) throw new Error(`no detector-emitted propagate-tags finding for ${parent} / ${tag}`);
	return found;
}

const tokenFor = (planId: string): ConfirmationToken => ({ confirmedByUser: true, planId });

describe('M1 full cycle over the seeded small vault (real service + executor)', () => {
	it('detect -> single repair -> undo -> gated batch (create-moc + detector-emitted propagate-tags) -> undoBatch, byte-exact', async () => {
		const harness = createHarness();
		await harness.indexVault();
		const originals = harness.fixture.contents();
		const progress: BatchProgressDetail[] = [];
		harness.service.addEventListener(BATCH_PROGRESS_EVENT, (event) => {
			progress.push((event as CustomEvent<BatchProgressDetail>).detail);
		});
		const reports: unknown[] = [];
		harness.detection.addEventListener(DETECTION_REPORT_EVENT, (event) => {
			reports.push((event as CustomEvent<DetectionReport>).detail);
		});

		// Detect: real detectors over the seeded vault, incl. the tag emitter.
		const report = await harness.detect();
		expect(reports).toHaveLength(1);
		const parentA = harness.manifest.pinnedTagParents[0];
		const parentB = harness.manifest.pinnedTagParents[1];
		if (parentA === undefined || parentB === undefined) throw new Error('manifest tag parents missing');
		const tagAFinding = tagFindingFor(report, parentA.parent, parentA.tag);
		expect(tagAFinding.suggestion.payload['missingChildren']).toEqual(parentA.missingChildren);
		expect(tagAFinding.suggestion.payload['totalChildren']).toBe(parentA.children.length);
		const tagBFinding = tagFindingFor(report, parentB.parent, parentB.tag);
		const singleFinding = report.findings.find(
			(finding) => finding.kind === 'missing-reciprocal' && finding.suggestion.kind === 'add-reciprocal',
		);
		expect(singleFinding, 'a detector-emitted add-reciprocal finding exists').toBeDefined();
		if (singleFinding === undefined) return;

		// Single repair: review (zero writes) -> token -> apply -> undo byte-for-byte.
		const reviewed = await harness.service.review(singleFinding.suggestion);
		expect(reviewed.ok).toBe(true);
		if (!reviewed.ok) return;
		expect(harness.fixture.contents()).toEqual(originals);
		expect(harness.fixture.processCalls()).toBe(0);
		const appliedSingle = await harness.service.apply(reviewed.value, tokenFor(reviewed.value.id));
		expect(appliedSingle.ok).toBe(true);
		const singleFile = reviewed.value.steps[0]?.file ?? '';
		expect(harness.fixture.content(singleFile)).not.toBe(originals[singleFile]);
		const undoneSingle = await harness.service.undo(reviewed.value.batchId);
		expect(undoneSingle.ok).toBe(true);
		expect(harness.fixture.contents()).toEqual(originals);

		// Batch: create-moc + the DETECTOR-EMITTED propagate-tags item (taken
		// from the detection report, never hand-built) + a below-gate item that
		// must be reported skipped with its reason, never silently dropped.
		const moc = mocInput(harness);
		const prepared = await harness.service.prepareBatch([
			moc,
			{ suggestion: tagAFinding.suggestion, finding: tagAFinding },
			{ suggestion: tagBFinding.suggestion, finding: tagBFinding },
		]);
		expect(prepared.items.map((item) => item.state)).toEqual(['pending', 'pending', 'skipped']);
		expect(prepared.items[2]?.reason).toContain('below-threshold');
		expect(prepared.items[2]?.reason).toContain('propagate-tags');
		expect(prepared.requiresConfirmation).toBe(false);
		const planFiles = [...new Set(prepared.plan.steps.map((step) => step.file))].sort();
		expect(planFiles).toContain(MOC_FILE);
		for (const missing of parentA.missingChildren) expect(planFiles).toContain(missing);

		const executed = await harness.service.executeBatch(prepared);
		expect(executed.ok).toBe(true);
		if (!executed.ok) return;
		expect(executed.value.report.state).toBe('applied');
		expect(executed.value.items.map((item) => item.state)).toEqual(['applied', 'applied', 'skipped']);
		const writtenProgress = progress.filter((entry) => entry.phase === 'written').map((entry) => entry.path);
		expect(new Set(writtenProgress)).toEqual(new Set(planFiles));
		expect(writtenProgress).toHaveLength(planFiles.length);

		// Byte-exact end states (T-08-14): the created MOC and the tag splice.
		expect(harness.fixture.content(MOC_FILE)).toBe(expectedMocContent(moc.members));
		for (const missing of parentA.missingChildren) {
			const before = originals[missing] ?? '';
			expect(harness.fixture.content(missing)).toBe(before.replace('tags: [hub]', `tags: [hub, ${parentA.tag}]`));
		}
		const memento = await harness.memento.load(prepared.plan.batchId);
		expect(memento?.state).toBe('applied');
		expect(memento?.files.map((file) => file.path).sort()).toEqual(planFiles);

		// undoBatch: every file byte-identical again, the created MOC deleted.
		const undoneBatch = await harness.service.undoBatch(prepared.plan.batchId);
		expect(undoneBatch.ok).toBe(true);
		expect(harness.fixture.contents()).toEqual(originals);
		expect(harness.fixture.vault.getFile(MOC_FILE)).toBeNull();
		expect((await harness.memento.load(prepared.plan.batchId))?.state).toBe('undone');
	}, 60_000);

	it('same-batch create-moc + append-link into the new MOC applies atomically and undoes whole (I-02-1)', async () => {
		const harness = createHarness();
		await harness.indexVault();
		const originals = harness.fixture.contents();
		await harness.detect();
		const parentA = harness.manifest.pinnedTagParents[0];
		if (parentA === undefined) throw new Error('manifest tag parent missing');
		const child = parentA.children[0];
		if (child === undefined) throw new Error('tag parent child missing');

		const moc = mocInput(harness);
		const linkSuggestion = {
			kind: 'add-reciprocal' as const,
			payload: { from: child, to: MOC_FILE },
		};
		const linkFinding: Finding = {
			id: 'm1-same-batch-link',
			kind: 'missing-reciprocal',
			confidence: 0.95,
			notes: [child, MOC_FILE],
			explanation: 'same-batch link from an existing child into the MOC this batch creates',
			suggestion: linkSuggestion,
		};
		const prepared = await harness.service.prepareBatch([
			moc,
			{ suggestion: linkSuggestion, finding: linkFinding },
		]);
		expect(prepared.items.map((item) => item.state)).toEqual(['pending', 'pending']);
		// Distinct files: the create and the append never share a before-image.
		expect(new Set(prepared.plan.steps.map((step) => step.file))).toEqual(new Set([MOC_FILE, child]));

		const executed = await harness.service.executeBatch(prepared);
		expect(executed.ok).toBe(true);
		if (!executed.ok) return;
		expect(executed.value.items.map((item) => item.state)).toEqual(['applied', 'applied']);
		expect(harness.fixture.content(MOC_FILE)).toBe(expectedMocContent(moc.members));
		expect(harness.fixture.content(child)).toContain(`%% sgh:repair %% [[${MOC_TITLE}]]`);

		const undone = await harness.service.undoBatch(prepared.plan.batchId);
		expect(undone.ok).toBe(true);
		expect(harness.fixture.contents()).toEqual(originals);
		expect(harness.fixture.vault.getFile(MOC_FILE)).toBeNull();
	}, 60_000);

	it('mid-batch external edit rolls the batch back and never clobbers the edited file', async () => {
		const harness = createHarness();
		await harness.indexVault();
		const originals = harness.fixture.contents();
		const report = await harness.detect();
		const parentA = harness.manifest.pinnedTagParents[0];
		if (parentA === undefined) throw new Error('manifest tag parent missing');
		const tagAFinding = tagFindingFor(report, parentA.parent, parentA.tag);
		const missingChild = parentA.missingChildren[0];
		if (missingChild === undefined) throw new Error('missing child missing');
		// Write order is canonical by file path: 'MOC - astronomy.md' (call 1)
		// sorts before 'notes/...' (call 2). Edit the child externally just
		// before its write lands.
		const externalContent = `${originals[missingChild] ?? ''}externally edited mid-batch\n`;
		harness.fixture.beforeWrite(2, async () => {
			await harness.fixture.externalModify(missingChild, externalContent);
		});

		const moc = mocInput(harness);
		const prepared = await harness.service.prepareBatch([
			moc,
			{ suggestion: tagAFinding.suggestion, finding: tagAFinding },
		]);
		expect(prepared.plan.steps.map((step) => step.file)).toEqual([MOC_FILE, missingChild]);

		const executed = await harness.service.executeBatch(prepared);
		expect(executed.ok).toBe(true);
		if (!executed.ok) return;
		expect(executed.value.report.state).toBe('rolled-back');
		expect(executed.value.items.map((item) => item.state)).toEqual(['failed', 'failed']);
		expect(executed.value.items[0]?.reason).toContain('rolled back');

		// The created MOC was rolled back (deleted); the externally edited
		// file keeps the user's bytes exactly - the batch never clobbered it -
		// and every other pre-batch file is byte-identical afterwards.
		expect(harness.fixture.vault.getFile(MOC_FILE)).toBeNull();
		expect(harness.fixture.content(missingChild)).toBe(externalContent);
		for (const [path, content] of Object.entries(harness.fixture.contents())) {
			if (path === missingChild) continue;
			expect(content, `byte-identical ${path}`).toBe(originals[path]);
		}
		expect((await harness.memento.load(prepared.plan.batchId))?.state).toBe('rolled-back');
	}, 60_000);

	it('learning bumps only scoring-side weights (detector output unchanged) and one refresh tick is scheduled post-cycle', async () => {
		vi.useFakeTimers();
		try {
			const harness = createHarness();
			await harness.indexVault();
			const originals = harness.fixture.contents();
			const order: string[] = [];
			const refreshRun = vi.fn(async () => {
				order.push('run');
				return ok(undefined);
			});
			const refreshAnalyze = vi.fn(async () => {
				order.push('analyze');
				return ok(undefined);
			});
			const scheduler = new RefreshScheduler({
				reports: harness.service,
				detection: { run: refreshRun, analyze: refreshAnalyze },
			});
			try {
				const firstReport = await harness.detect();
				const findingsBefore = JSON.parse(JSON.stringify(firstReport.findings)) as Finding[];
				const parentA = harness.manifest.pinnedTagParents[0];
				if (parentA === undefined) throw new Error('manifest tag parent missing');
				const tagAFinding = tagFindingFor(firstReport, parentA.parent, parentA.tag);

				const prepared = await harness.service.prepareBatch([
					mocInput(harness),
					{ suggestion: tagAFinding.suggestion, finding: tagAFinding },
				]);
				const executed = await harness.service.executeBatch(prepared);
				expect(executed.ok).toBe(true);
				if (!executed.ok) throw new Error('batch execution failed in learning leg');
				expect(executed.value.items.map((item) => item.state)).toEqual(['applied', 'applied']);
				// Accepted batch items bumped their kinds' weights (scoring side
				// only). Undo does not un-learn.
				expect(harness.weights()['create-moc']).toBeCloseTo(1.1);
				expect(harness.weights()['propagate-tags']).toBeCloseTo(1.1);

				const undone = await harness.service.undoBatch(prepared.plan.batchId);
				expect(undone.ok).toBe(true);
				expect(harness.fixture.contents()).toEqual(originals);

				// P8-2 re-pinned at cycle level: with weights bumped but the vault
				// byte-identical again, detection output is unchanged.
				await harness.reindexPaths(prepared.plan.steps.map((step) => step.file));
				const secondReport = await harness.detect();
				expect(secondReport.findings).toEqual(findingsBefore);

				// REP-13 leg: the applied + undone reports coalesce (fake time
				// never advanced between them) into exactly one tick.
				expect(refreshRun).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(500);
				expect(refreshRun).toHaveBeenCalledTimes(1);
				expect(refreshAnalyze).toHaveBeenCalledTimes(1);
				expect(order).toEqual(['run', 'analyze']);
				await vi.advanceTimersByTimeAsync(5000);
				expect(refreshRun).toHaveBeenCalledTimes(1);
				expect(refreshAnalyze).toHaveBeenCalledTimes(1);
			} finally {
				scheduler.dispose();
			}
		} finally {
			vi.useRealTimers();
		}
	}, 60_000);
});
