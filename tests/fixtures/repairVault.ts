/**
 * Repair write-path fixture: a real obsidian-test-mocks vault (A/B/C notes with body
 * and frontmatter links) exposed through the `RepairVault` port, with hooks that
 * interleave an external write before an exact write position and inject a failure at
 * one. The vault is built with `createConfiguredApp` like every other fixture, so the
 * `obsidian` specifier resolves through the test alias, never the real package.
 */
import type { App, TFile } from 'obsidian';
import type { RepairVault } from '../../src/core/repair/repairPlan';
import { createConfiguredApp } from '../conftest';

/** Default notes: body links in A and B, a frontmatter link block in C. */
export const DEFAULT_REPAIR_FILES: Record<string, string> = {
	'A.md': '# A\n\nBody link to [[C]].\n',
	'B.md': '# B\n\nBack to [[A]].\n',
	'C.md': '---\nup: "[[A]]"\ntags: [hub]\n---\n\n# C\n\nFrontmatter block plus body.\n',
};

export interface RepairVaultOptions {
	/** Extra or overriding notes on top of {@link DEFAULT_REPAIR_FILES}. */
	files?: Record<string, string>;
}

export interface RepairVaultFixture {
	app: App;
	/** The instrumented port the executor drives. */
	vault: RepairVault;
	/** Current content of one note, read synchronously from the in-memory adapter. */
	content(path: string): string;
	/** Current content of every tracked file. */
	contents(): Record<string, string>;
	/** Writes through the vault immediately, exactly like a concurrent editor. */
	externalModify(path: string, content: string): Promise<void>;
	/** Deletes a note through the vault, exactly like a concurrent editor. */
	externalDelete(path: string): Promise<void>;
	/** Current mtime of one note, to prove a failed write did not touch it. */
	mtime(path: string): number;
	/** Runs `hook` right before the `position`-th (1-based) write call (process/create/deleteFile share one sequence). */
	beforeWrite(position: number, hook: () => Promise<void>): void;
	/** Makes the `position`-th (1-based) write call reject. */
	failWriteAt(position: number): void;
	/** Holds the next write call until the returned release runs (idempotent). */
	pauseWrites(): () => void;
	/** `start:<path>` / `end:<path>` in the order writes actually happened. */
	writeLog(): readonly string[];
	/** How many write calls (process/create/deleteFile) the executor made. */
	processCalls(): number;
	/** How many `create` calls actually reached the vault. */
	createCalls(): number;
	/** How many `deleteFile` calls actually reached the vault. */
	deleteCalls(): number;
}

export function createRepairVault(options: RepairVaultOptions = {}): RepairVaultFixture {
	const app = createConfiguredApp({ ...DEFAULT_REPAIR_FILES, ...options.files });
	const log: string[] = [];
	const hooks = new Map<number, () => Promise<void>>();
	let calls = 0;
	let creates = 0;
	let deletes = 0;
	let failAt = -1;
	let hold: { promise: Promise<void>; release: () => void } | null = null;

	const requireFile = (path: string) => {
		const file = app.vault.getFileByPath(path);
		if (file === null) throw new Error(`repair fixture: no file at ${path}`);
		return file;
	};

	// The mock's synchronous read is not part of the Vault augmentation the test
	// tsconfig sees, so it is reached through its own structural contract.
	const readSync = (app.vault as unknown as { readSync__(file: TFile): string }).readSync__.bind(
		app.vault,
	);

	// One instrumentation gate for every write primitive: process, create and
	// deleteFile share the fail/hook/hold/log sequence, counted in call order.
	async function gate<T>(path: string, op: () => Promise<T>): Promise<T> {
		calls += 1;
		if (calls === failAt) throw new Error(`injected write failure at call ${calls}`);
		const hook = hooks.get(calls);
		hooks.delete(calls);
		if (hook !== undefined) await hook();
		log.push(`start:${path}`);
		if (hold !== null) {
			const held = hold;
			hold = null;
			await held.promise;
		}
		const result = await op();
		log.push(`end:${path}`);
		return result;
	}

	const vault: RepairVault = {
		getFile: (path) => app.vault.getFileByPath(path),
		read: (path) => app.vault.read(requireFile(path)),
		process: (path, fn) => gate(path, () => app.vault.process(requireFile(path), fn)),
		create: (path, data) =>
			gate(path, async () => {
				creates += 1;
				return app.vault.create(path, data);
			}),
		deleteFile: (path) =>
			gate(path, async () => {
				deletes += 1;
				await app.fileManager.trashFile(requireFile(path));
			}),
	};

	return {
		app,
		vault,
		content: (path) => readSync(requireFile(path)),
		contents: () =>
			Object.fromEntries(app.vault.getFiles().map((file) => [file.path, readSync(file)])),
		externalModify: async (path, content) => {
			await app.vault.modify(requireFile(path), content);
		},
		externalDelete: async (path) => {
			await app.fileManager.trashFile(requireFile(path));
		},
		mtime: (path) => requireFile(path).stat.mtime,
		beforeWrite: (position, hook) => {
			hooks.set(position, hook);
		},
		failWriteAt: (position) => {
			failAt = position;
		},
		pauseWrites: () => {
			let release!: () => void;
			const promise = new Promise<void>((resolve) => {
				release = resolve;
			});
			hold = { promise, release };
			return () => release();
		},
		writeLog: () => [...log],
		processCalls: () => calls,
		createCalls: () => creates,
		deleteCalls: () => deletes,
	};
}
