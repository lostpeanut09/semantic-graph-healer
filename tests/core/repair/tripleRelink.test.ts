import { describe, expect, it } from 'vitest';
import type { App } from 'obsidian';
import { parseLinktext } from 'obsidian';
import { SerialQueue } from '../../../src/infra/serialQueue';
import { RepairExecutor } from '../../../src/core/repair/executor';
import { planForSuggestion } from '../../../src/core/repair/planner';
import {
	planTripleRelink,
	type LinkResolver,
	type MetadataOracle,
	type TripleRelinkDeps,
} from '../../../src/core/repair/tripleRelink';
import type {
	BatchReport,
	HistoryEntry,
	HistoryPort,
	MementoBatch,
	MementoPort,
	PostWriteOracle,
	PostWriteVerdict,
} from '../../../src/core/repair/repairPlan';
import { createRepairVault, type RepairVaultFixture } from '../../fixtures/repairVault';

/** In-memory journal implementing the port. */
class MemoryMemento implements MementoPort {
	readonly batches = new Map<string, MementoBatch>();
	readonly reports = new Map<string, BatchReport>();

	async prepare(batch: MementoBatch): Promise<void> {
		this.batches.set(batch.batchId, { ...batch, files: [...batch.files] });
	}

	async markApplied(batchId: string): Promise<void> {
		this.transition(batchId, 'applied');
	}

	async markUndone(batchId: string): Promise<void> {
		this.transition(batchId, 'undone');
	}

	async markRolledBack(batchId: string, report: BatchReport): Promise<void> {
		this.reports.set(batchId, report);
		this.transition(batchId, 'rolled-back');
	}

	async markPartial(batchId: string, report: BatchReport): Promise<void> {
		this.reports.set(batchId, report);
		this.transition(batchId, 'partial');
	}

	async scanPrepared(): Promise<readonly MementoBatch[]> {
		return [...this.batches.values()].filter((batch) => batch.state === 'prepared');
	}

	async load(batchId: string): Promise<MementoBatch | null> {
		return this.batches.get(batchId) ?? null;
	}

	private transition(batchId: string, state: MementoBatch['state']): void {
		const batch = this.batches.get(batchId);
		if (batch === undefined) throw new Error(`no batch ${batchId}`);
		this.batches.set(batchId, { ...batch, state });
	}
}

/** Session history implementing the port. */
class MemoryHistory implements HistoryPort {
	readonly entries: HistoryEntry[] = [];

	record(entry: HistoryEntry): void {
		this.entries.push(entry);
	}

	list(): readonly HistoryEntry[] {
		return this.entries;
	}
}

/** The vault resolution primitives, backed by Obsidian's own mock implementation. */
function resolverFor(app: App): LinkResolver {
	return {
		parseLinktext: (link) => parseLinktext(link),
		linktextPath: (link) => parseLinktext(link).path,
		resolveLinkpath: (linkpath, sourcePath) =>
			app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath)?.path ?? null,
		fileToLinktext: (targetPath, sourcePath) => {
			const target = app.vault.getFileByPath(targetPath);
			return target === null
				? targetPath.replace(/\.md$/u, '')
				: app.metadataCache.fileToLinktext(target, sourcePath, true);
		},
	};
}

/** The real mock metadata cache as the oracle. */
function metadataFor(app: App): MetadataOracle {
	return {
		getFileCache: (path) => {
			const file = app.vault.getFileByPath(path);
			if (file === null) return null;
			return app.metadataCache.getFileCache(file);
		},
	};
}

const SUGGESTION = {
	kind: 'triple-relink',
	payload: { source: 'A.md', middle: 'B.md', target: 'C.md' },
} as const;

/** A→C is a frontmatter link (key up) and C→A is its reciprocal (key down). */
const CHAIN_FILES: Record<string, string> = {
	'A.md': '---\nup: "[[C]]"\n---\n\n# A\n',
	'B.md': '---\ntags: [middle]\n---\n\n# B\n',
	'C.md': '---\ndown: "[[A]]"\n---\n\n# C\n',
};

/** A→C is a body link, so the documented default is add-only. */
const BODY_FILES: Record<string, string> = {
	'A.md': '# A\n\nBody link to [[C]].\n',
	'B.md': '# B\n\nNo links yet.\n',
	'C.md': '# C\n\nTarget.\n',
};

function harness(files: Record<string, string> = CHAIN_FILES): {
	fixture: RepairVaultFixture;
	deps: TripleRelinkDeps;
} {
	const fixture = createRepairVault({ files });
	return {
		fixture,
		deps: { vault: fixture.vault, links: resolverFor(fixture.app), metadata: metadataFor(fixture.app) },
	};
}

function executorFor(
	fixture: RepairVaultFixture,
	extra: { oracle?: PostWriteOracle; log?: (message: string) => void } = {},
): { executor: RepairExecutor; memento: MemoryMemento; history: MemoryHistory } {
	const memento = new MemoryMemento();
	const history = new MemoryHistory();
	const executor = new RepairExecutor({
		queue: new SerialQueue(),
		memento,
		history,
		vault: fixture.vault,
		now: () => 42,
		...(extra.oracle === undefined ? {} : { oracle: extra.oracle }),
		...(extra.log === undefined ? {} : { log: extra.log }),
	});
	return { executor, memento, history };
}

function oracleReturning(
	verdict: PostWriteVerdict | ((path: string) => PostWriteVerdict),
): PostWriteOracle {
	return {
		verify: async (path) => (typeof verdict === 'function' ? verdict(path) : verdict),
	};
}

describe('planTripleRelink', () => {
	it('plans a chain rewrite when the direct edge is a frontmatter link', async () => {
		const { deps } = harness();
		const result = await planTripleRelink(SUGGESTION, { ...deps, ids: { id: 'p', batchId: 'b' } });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.reason.interpretation).toBe('chain-rewrite');
		expect(result.value.steps.map((step) => [step.kind, step.file])).toEqual([
			['frontmatter-link-edit', 'A.md'],
			['frontmatter-link-insert', 'B.md'],
			['frontmatter-link-edit', 'C.md'],
		]);
	});

	it('flags the interpretations that remove or retarget content as destructive', async () => {
		const chain = await planTripleRelink(SUGGESTION, harness().deps);
		expect(chain.ok).toBe(true);
		if (!chain.ok) return;
		expect(chain.value.reason.destructive).toBe(true);

		const addOnly = await planTripleRelink(SUGGESTION, harness(BODY_FILES).deps);
		expect(addOnly.ok).toBe(true);
		if (!addOnly.ok) return;
		expect(addOnly.value.reason.destructive).toBe(false);

		const replace = await planTripleRelink(SUGGESTION, {
			...harness(BODY_FILES).deps,
			removeDirect: true,
		});
		expect(replace.ok).toBe(true);
		if (!replace.ok) return;
		expect(replace.value.reason.destructive).toBe(true);
	});

	it('mints a fresh batch id for two identical plans, so no journal record is overwritten', async () => {
		const { deps } = harness();
		const one = await planTripleRelink(SUGGESTION, deps);
		const two = await planTripleRelink(SUGGESTION, deps);
		expect(one.ok && two.ok).toBe(true);
		if (!one.ok || !two.ok) return;
		expect(one.value.batchId).not.toBe(two.value.batchId);
		expect(one.value.id).not.toBe(two.value.id);
	});

	it('rejects a frontmatter chain whose target has no reciprocal backlink', async () => {
		const { deps } = harness({
			...CHAIN_FILES,
			'C.md': '---\ntags: [target]\n---\n\n# C\n',
		});
		const result = await planTripleRelink(SUGGESTION, deps);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('no_reciprocal_chain');
	});

	it('plans add-only for a body direct edge and leaves the target untouched', async () => {
		const { deps } = harness(BODY_FILES);
		const result = await planTripleRelink(SUGGESTION, deps);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.reason.interpretation).toBe('add-only');
		expect(result.value.steps.map((step) => [step.kind, step.file])).toEqual([
			['append-link', 'A.md'],
			['append-link', 'B.md'],
		]);
	});

	it('replaces the direct body link only when the caller asks for it', async () => {
		const { deps } = harness(BODY_FILES);
		const result = await planTripleRelink(SUGGESTION, { ...deps, removeDirect: true });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.reason.interpretation).toBe('replace-direct');
		expect(result.value.steps.map((step) => [step.kind, step.file])).toEqual([
			['body-link-edit', 'A.md'],
			['append-link', 'B.md'],
		]);
	});

	it('rejects when the direct A->C edge does not exist', async () => {
		const { deps } = harness({
			'A.md': '# A\n\nNothing here.\n',
			'B.md': '# B\n',
			'C.md': '# C\n',
		});
		const result = await planTripleRelink(SUGGESTION, deps);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('pre_state_mismatch');
	});

	it('rejects a file whose frontmatter is already unparseable before planning any write', async () => {
		const { deps, fixture } = harness({
			...CHAIN_FILES,
			'B.md': '---\nrel: [[broken\n---\n\n# B\n',
		});
		const result = await planTripleRelink(SUGGESTION, deps);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unparseable_frontmatter');
		expect(fixture.processCalls()).toBe(0);
	});

	it('is registered in the planner registry and keeps dependency order, not path order', async () => {
		const files = {
			'Z.md': '---\nup: "[[M]]"\n---\n\n# Z\n',
			'A.md': '---\ntags: [middle]\n---\n\n# A\n',
			'M.md': '---\ndown: "[[Z]]"\n---\n\n# M\n',
		};
		const { deps } = harness(files);
		const planned = await planForSuggestion(
			{ kind: 'triple-relink', payload: { source: 'Z.md', middle: 'A.md', target: 'M.md' } },
			{ id: 'plan-x', batchId: 'batch-x' },
			deps,
		);
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		expect(planned.value.id).toBe('plan-x');
		expect(planned.value.batchId).toBe('batch-x');
		expect(planned.value.steps.map((step) => step.file)).toEqual(['Z.md', 'A.md', 'M.md']);
	});
});

describe('triple relink through the executor', () => {
	it('rewrites the frontmatter chain on all three notes and re-parses clean', async () => {
		const { fixture, deps } = harness();
		const planned = await planTripleRelink(SUGGESTION, { ...deps, ids: { id: 'p', batchId: 'b' } });
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		const { executor } = executorFor(fixture);
		const executed = await executor.execute(planned.value);
		expect(executed.ok).toBe(true);

		expect(fixture.content('A.md')).toBe('---\nup: "[[B]]"\n---\n\n# A\n');
		expect(fixture.content('B.md')).toBe('---\ntags: [middle]\nup: "[[C]]"\n---\n\n# B\n');
		expect(fixture.content('C.md')).toBe('---\ndown: "[[B]]"\n---\n\n# C\n');
		for (const path of ['A.md', 'B.md', 'C.md']) {
			const content = fixture.content(path);
			expect(content.startsWith('---\n')).toBe(true);
			expect(content.split('---').length).toBe(3);
		}
	});

	it('aborts and rolls back when an external write lands between the A and B steps', async () => {
		const { fixture, deps } = harness();
		const planned = await planTripleRelink(SUGGESTION, { ...deps, ids: { id: 'p', batchId: 'b' } });
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		const originalA = fixture.content('A.md');
		const originalC = fixture.content('C.md');
		const externalB = '---\nexternal: true\n---\n\n# B edited elsewhere\n';
		fixture.beforeWrite(2, () => fixture.externalModify('B.md', externalB));

		const { executor } = executorFor(fixture);
		const executed = await executor.execute(planned.value);

		expect(executed.ok).toBe(false);
		expect(fixture.content('A.md')).toBe(originalA);
		expect(fixture.content('B.md')).toBe(externalB);
		expect(fixture.content('C.md')).toBe(originalC);
		expect(fixture.content('B.md').startsWith('---\n')).toBe(true);
		expect(fixture.writeLog().filter((entry) => entry === 'end:B.md')).toEqual([]);
	});

	it('re-plans to a skip report instead of adding a duplicate link', async () => {
		const { fixture, deps } = harness();
		const planned = await planTripleRelink(SUGGESTION, { ...deps, ids: { id: 'p', batchId: 'b' } });
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		const { executor } = executorFor(fixture);
		expect((await executor.execute(planned.value)).ok).toBe(true);

		const again = await planTripleRelink(SUGGESTION, deps);
		expect(again.ok).toBe(true);
		if (!again.ok) return;
		expect(again.value.steps).toEqual([]);
		expect(again.value.reason.interpretation).toBe('skip-duplicate');
	});

	it('undo restores all three files byte-exactly', async () => {
		const { fixture, deps } = harness();
		const originals = fixture.contents();
		const planned = await planTripleRelink(SUGGESTION, { ...deps, ids: { id: 'p', batchId: 'b' } });
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		const { executor } = executorFor(fixture);
		expect((await executor.execute(planned.value)).ok).toBe(true);
		const undone = await executor.undo(planned.value.batchId);
		expect(undone.ok).toBe(true);
		expect(fixture.contents()).toEqual(originals);
	});

	it('rolls the batch back when the post-write oracle reports a parse failure', async () => {
		const { fixture, deps } = harness();
		const originals = fixture.contents();
		const planned = await planTripleRelink(SUGGESTION, { ...deps, ids: { id: 'p', batchId: 'b' } });
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		const { executor, memento } = executorFor(fixture, {
			oracle: oracleReturning((path) => (path === 'B.md' ? 'parse-failure' : 'ok')),
		});
		const executed = await executor.execute(planned.value);
		expect(executed.ok).toBe(false);
		expect(memento.batches.get('b')?.state).toBe('rolled-back');
		expect(fixture.contents()).toEqual(originals);
	});

	it('logs a timeout as unverified without rolling back', async () => {
		const { fixture, deps } = harness();
		const planned = await planTripleRelink(SUGGESTION, { ...deps, ids: { id: 'p', batchId: 'b' } });
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		const logs: string[] = [];
		const { executor } = executorFor(fixture, {
			oracle: oracleReturning('unverified'),
			log: (message) => logs.push(message),
		});
		expect((await executor.execute(planned.value)).ok).toBe(true);
		expect(logs.some((line) => line.includes('unverified'))).toBe(true);
	});
});
