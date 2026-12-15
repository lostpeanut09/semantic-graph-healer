import { describe, expect, it } from 'vitest';
import { SerialQueue } from '../../../src/infra/serialQueue';
import { RepairExecutor } from '../../../src/core/repair/executor';
import {
	planForSuggestion,
	type PlannerDeps,
} from '../../../src/core/repair/planner';
import type { Suggestion } from '../../../src/core/detection/types';
import { InMemoryMemento, SessionHistory } from '../../../src/services/repairService';
import { createRepairVault } from '../../fixtures/repairVault';

/** A create-moc suggestion over the Phase 06 payload shape. */
function mocSuggestion(
	payload: Record<string, unknown>,
): Suggestion {
	return { kind: 'create-moc', payload };
}

/** The canonical payload: community 7 titled by its most common folder. */
const CANONICAL = mocSuggestion({
	community: 7,
	title: 'MOC - Notes',
	members: ['notes/B.md', 'A.md'],
});

/** An exact-case existence stub over a fixed path set (the planner must fold casing itself). */
function existsExact(paths: readonly string[]): (path: string) => boolean {
	const known = new Set(paths);
	return (path) => known.has(path);
}

describe('create-moc planner', () => {
	it('plans one create-file step with the payload title verbatim and members in payload order', async () => {
		const result = await planForSuggestion(CANONICAL, {}, { exists: existsExact([]) });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.reason.suggestionKind).toBe('create-moc');
		// OQ-1 pinned: the Phase 06 prefix form 'MOC - <folder>' is consumed
		// VERBATIM - never rewritten to the CONTEXT autonomous suffix form.
		expect(result.value.steps).toEqual([
			{
				kind: 'create-file',
				file: 'MOC - Notes.md',
				content: '# MOC - Notes\n- [[notes/B]]\n- [[A]]\n',
			},
		]);
	});

	it('unique-ifies the collision chain to the first free (2)/(3) name', async () => {
		const result = await planForSuggestion(
			CANONICAL,
			{},
			{ exists: existsExact(['MOC - Notes.md', 'MOC - Notes (2).md']) },
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.steps).toEqual([
			{
				kind: 'create-file',
				file: 'MOC - Notes (3).md',
				// The heading still carries the verbatim payload title.
				content: '# MOC - Notes\n- [[notes/B]]\n- [[A]]\n',
			},
		]);
	});

	it('compares collisions case-folded: a lowercased existing note blocks the authored casing', async () => {
		const result = await planForSuggestion(
			CANONICAL,
			{},
			// P8-10 pin: on the Windows test vault 'moc - notes.md' collides with
			// 'MOC - Notes.md', so the planner must never hand that path to create.
			{ exists: existsExact(['moc - notes.md', 'moc - notes (2).md']) },
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.steps[0]).toMatchObject({
			kind: 'create-file',
			file: 'MOC - Notes (3).md',
		});
	});

	it('folds existing paths: an authored-casing note blocks a differently-cased candidate', async () => {
		const result = await planForSuggestion(
			mocSuggestion({ community: 1, title: 'MOC - chemistry', members: ['A.md'] }),
			{},
			{ existingPaths: ['MOC - Chemistry.md'] },
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.steps[0]).toMatchObject({
			kind: 'create-file',
			file: 'MOC - chemistry (2).md',
		});
	});

	it('refuses titles with traversal segments, backslashes or control characters', async () => {
		for (const title of ['../evil', 'a/../../b', 'a\\b', 'bad\ntitle', 'bad\x00title']) {
			const result = await planForSuggestion(
				mocSuggestion({ community: 1, title, members: ['A.md'] }),
				{},
				{ exists: existsExact([]) },
			);
			expect(result.ok, JSON.stringify(title)).toBe(false);
			if (result.ok) continue;
			expect(result.error.kind).toBe('unknown_suggestion');
		}
	});

	it('refuses typed instead of hanging when every unique-ify candidate is taken', async () => {
		const result = await planForSuggestion(CANONICAL, {}, { exists: () => true });
		expect(result.ok).toBe(false);
	});

	it('places the MOC in the folder when the payload title carries a path', async () => {
		const deps: PlannerDeps = { exists: existsExact([]) };
		const result = await planForSuggestion(
			mocSuggestion({ community: 1, title: 'notes/MOC - Deep', members: ['notes/A.md'] }),
			{},
			deps,
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.steps).toEqual([
			{
				kind: 'create-file',
				file: 'notes/MOC - Deep.md',
				content: '# notes/MOC - Deep\n- [[notes/A]]\n',
			},
		]);
	});

	it('rejects malformed payloads with a typed unknown_suggestion, never a throw', async () => {
		const malformed: Record<string, unknown>[] = [
			{ community: 7, members: ['A.md'] },
			{ community: 'seven', title: 'MOC - Notes', members: ['A.md'] },
			{ community: 7, title: '', members: ['A.md'] },
			{ community: 7, title: 'MOC - Notes', members: 'A.md' },
			{ community: 7, title: 'MOC - Notes', members: ['A.md', 42] },
		];
		for (const payload of malformed) {
			const result = await planForSuggestion(mocSuggestion(payload), {}, {});
			expect(result.ok).toBe(false);
			if (result.ok) continue;
			expect(result.error.kind).toBe('unknown_suggestion');
			if (result.error.kind === 'unknown_suggestion') {
				expect(result.error.suggestionKind).toBe('create-moc');
			}
		}
	});

	it('creates through the real executor and undo deletes only the byte-equal created note', async () => {
		const fixture = createRepairVault({
			files: { 'notes/B.md': '# B\n', 'A.md': '# A\n' },
		});
		const executor = new RepairExecutor({
			queue: new SerialQueue(),
			memento: new InMemoryMemento(),
			history: new SessionHistory(),
			vault: fixture.vault,
			now: () => 42,
		});
		const deps: PlannerDeps = {
			exists: (path) => fixture.vault.getFile(path) !== null,
		};
		const planned = await planForSuggestion(
			CANONICAL,
			{ id: 'plan-moc-create', batchId: 'batch-moc-create' },
			deps,
		);
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;

		const executed = await executor.execute(planned.value);
		expect(executed.ok).toBe(true);
		expect(fixture.content('MOC - Notes.md')).toBe(
			'# MOC - Notes\n- [[notes/B]]\n- [[A]]\n',
		);
		expect(fixture.createCalls()).toBe(1);

		const undone = await executor.undo('batch-moc-create');
		expect(undone.ok).toBe(true);
		expect(fixture.vault.getFile('MOC - Notes.md')).toBeNull();
		expect(fixture.deleteCalls()).toBe(1);
	});

	it('undo refuses a user-edited created MOC and leaves the edited file byte-for-byte intact', async () => {
		const fixture = createRepairVault({
			files: { 'notes/B.md': '# B\n', 'A.md': '# A\n' },
		});
		const executor = new RepairExecutor({
			queue: new SerialQueue(),
			memento: new InMemoryMemento(),
			history: new SessionHistory(),
			vault: fixture.vault,
			now: () => 42,
		});
		const deps: PlannerDeps = {
			exists: (path) => fixture.vault.getFile(path) !== null,
		};
		const planned = await planForSuggestion(
			CANONICAL,
			{ id: 'plan-moc-edited', batchId: 'batch-moc-edited' },
			deps,
		);
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		await executor.execute(planned.value);
		const authored = fixture.content('MOC - Notes.md');
		const edited = `${authored}user wrote this after creation\n`;
		await fixture.externalModify('MOC - Notes.md', edited);

		const undone = await executor.undo('batch-moc-edited');

		expect(undone.ok).toBe(false);
		if (!undone.ok) expect(undone.error.kind).toBe('conflict');
		expect(fixture.content('MOC - Notes.md')).toBe(edited);
		expect(fixture.deleteCalls()).toBe(0);
	});
});
