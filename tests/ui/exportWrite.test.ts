import { describe, expect, it } from 'vitest';
import {
	DEFAULT_EXPORT_FOLDER,
	writeExport,
	type ExportWriteDeps,
} from '../../src/ui/exportWrite';

/** Fixed injected clock: 2026-12-15 in UTC. */
const NOW_MS = Date.UTC(2026, 11, 15, 9, 0, 0);
const DATE_STAMP = '2026-12-15';
const BASE_NAME = `sgh-export-findings-${DATE_STAMP}.csv`;
const BASE_PATH = `${DEFAULT_EXPORT_FOLDER}/${BASE_NAME}`;

interface FakeState {
	folders: Set<string>;
	files: Map<string, string>;
	createError: Error | null;
}

function makeState(overrides: Partial<FakeState> = {}): FakeState {
	return { folders: new Set(), files: new Map(), createError: null, ...overrides };
}

function makeDeps(state: FakeState): {
	deps: ExportWriteDeps;
	calls: { exists: string[]; create: string[]; createFolder: string[] };
} {
	const calls = { exists: [] as string[], create: [] as string[], createFolder: [] as string[] };
	const deps: ExportWriteDeps = {
		exists: (path: string) => {
			calls.exists.push(path);
			return Promise.resolve(state.folders.has(path) || state.files.has(path));
		},
		create: (path: string, data: string) => {
			calls.create.push(path);
			if (state.createError !== null) throw state.createError;
			if (state.files.has(path)) throw new Error(`File exists: ${path}`);
			state.files.set(path, data);
			return Promise.resolve(undefined);
		},
		createFolder: (path: string) => {
			calls.createFolder.push(path);
			state.folders.add(path);
			return Promise.resolve(undefined);
		},
		now: () => NOW_MS,
	};
	return { deps, calls };
}

describe('export writer', () => {
	it('ensures the plugin-owned default folder and writes the dated filename from the injected clock', async () => {
		const state = makeState();
		const { deps, calls } = makeDeps(state);
		const result = await writeExport(deps, {
			folderSetting: '',
			topic: 'findings',
			extension: 'csv',
			content: 'a,b\n1,2\n',
		});
		expect(result).toEqual({ ok: true, path: BASE_PATH });
		expect(DEFAULT_EXPORT_FOLDER).toBe('Semantic Graph Healer/exports');
		expect(calls.createFolder).toEqual([DEFAULT_EXPORT_FOLDER]);
		expect(calls.create).toEqual([BASE_PATH]);
		expect(state.files.get(BASE_PATH)).toBe('a,b\n1,2\n');
	});

	it('suffixes collisions with -2 then -3 and never creates on an existing path', async () => {
		const secondPath = `${DEFAULT_EXPORT_FOLDER}/sgh-export-findings-${DATE_STAMP}-2.csv`;
		const thirdPath = `${DEFAULT_EXPORT_FOLDER}/sgh-export-findings-${DATE_STAMP}-3.csv`;
		const state = makeState({
			folders: new Set([DEFAULT_EXPORT_FOLDER]),
			files: new Map([
				[BASE_PATH, 'original'],
				[secondPath, 'second'],
			]),
		});
		const { deps, calls } = makeDeps(state);
		const result = await writeExport(deps, {
			folderSetting: '',
			topic: 'findings',
			extension: 'csv',
			content: 'new content',
		});
		expect(result).toEqual({ ok: true, path: thirdPath });
		expect(calls.createFolder).toEqual([]);
		expect(calls.create).toEqual([thirdPath]);
		expect(state.files.get(BASE_PATH)).toBe('original');
		expect(state.files.get(secondPath)).toBe('second');
		expect(state.files.get(thirdPath)).toBe('new content');
	});

	it.each([
		'../escape',
		'/absolute',
		'..\\escape',
		'C:/evil',
		'C:\\evil',
		'Reports/../../escape',
	])('rejects traversal folder %s with a typed failure and zero adapter calls', async (folderSetting) => {
		const state = makeState();
		const { deps, calls } = makeDeps(state);
		const result = await writeExport(deps, {
			folderSetting,
			topic: 'findings',
			extension: 'csv',
			content: 'data',
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('invalid_folder');
		expect(calls.exists).toEqual([]);
		expect(calls.create).toEqual([]);
		expect(calls.createFolder).toEqual([]);
		expect(state.files.size).toBe(0);
	});

	it('normalizes backslashes and trailing slashes in a nested valid folder', async () => {
		const state = makeState();
		const { deps, calls } = makeDeps(state);
		const result = await writeExport(deps, {
			folderSetting: 'Reports\\2026\\',
			topic: 'findings',
			extension: 'csv',
			content: 'data',
		});
		expect(result).toEqual({ ok: true, path: `Reports/2026/${BASE_NAME}` });
		expect(calls.createFolder).toEqual(['Reports/2026']);
	});

	it('recreates a folder that was deleted since it was set', async () => {
		const state = makeState();
		const { deps, calls } = makeDeps(state);
		const result = await writeExport(deps, {
			folderSetting: 'Reports/2026',
			topic: 'findings',
			extension: 'csv',
			content: 'data',
		});
		expect(result.ok).toBe(true);
		expect(calls.createFolder).toEqual(['Reports/2026']);
	});

	it('returns a typed failure carrying the path when create throws despite the exists pre-check', async () => {
		const state = makeState({
			folders: new Set([DEFAULT_EXPORT_FOLDER]),
			createError: new Error('already exists (race)'),
		});
		const { deps, calls } = makeDeps(state);
		const result = await writeExport(deps, {
			folderSetting: '',
			topic: 'findings',
			extension: 'csv',
			content: 'data',
		});
		expect(result).toEqual({
			ok: false,
			error: { kind: 'create_failed', path: BASE_PATH, message: 'already exists (race)' },
		});
		expect(calls.create).toEqual([BASE_PATH]);
		expect(state.files.size).toBe(0);
	});

	it('sanitizes the topic to lowercase alphanumerics and hyphens so it cannot inject path segments', async () => {
		const state = makeState({ folders: new Set([DEFAULT_EXPORT_FOLDER]) });
		const { deps } = makeDeps(state);
		const result = await writeExport(deps, {
			folderSetting: '',
			topic: '../../Evil Topic!',
			extension: 'csv',
			content: 'data',
		});
		expect(result).toEqual({
			ok: true,
			path: `${DEFAULT_EXPORT_FOLDER}/sgh-export-evil-topic-${DATE_STAMP}.csv`,
		});
		if (result.ok) {
			const filename = result.path.split('/').pop() ?? '';
			expect(filename).not.toContain('..');
			expect(filename).toMatch(/^sgh-export-[a-z0-9-]+-\d{4}-\d{2}-\d{2}\.csv$/);
		}

		const dotted = makeDeps(makeState({ folders: new Set([DEFAULT_EXPORT_FOLDER]) }));
		const dottedResult = await writeExport(dotted.deps, {
			folderSetting: '',
			topic: 'findings',
			extension: '.CSV',
			content: 'data',
		});
		expect(dottedResult).toEqual({ ok: true, path: BASE_PATH });
	});

	it('notifies the outcome exactly once on success and on a create race', async () => {
		const messages: string[] = [];
		const notify = (message: string): void => {
			messages.push(message);
		};
		const okFake = makeDeps(makeState({ folders: new Set([DEFAULT_EXPORT_FOLDER]) }));
		await writeExport(okFake.deps, {
			folderSetting: '',
			topic: 'findings',
			extension: 'csv',
			content: 'data',
			notify,
		});
		expect(messages).toEqual([`Export saved to ${BASE_PATH}`]);

		const raceFake = makeDeps(
			makeState({
				folders: new Set([DEFAULT_EXPORT_FOLDER]),
				createError: new Error('already exists (race)'),
			}),
		);
		await writeExport(raceFake.deps, {
			folderSetting: '',
			topic: 'findings',
			extension: 'csv',
			content: 'data',
			notify,
		});
		expect(messages).toEqual([
			`Export saved to ${BASE_PATH}`,
			`Export failed for ${BASE_PATH}: already exists (race)`,
		]);
	});
});
