import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawGenerator from '../../scripts/generate-mock-vault.mjs';

interface Manifest {
	seed: number;
	profile: string;
	noteCount: number;
	counts: Record<string, number>;
	pinnedCycle: string[];
	pinnedSinks: string[];
	pinnedTagParents: { parent: string; tag: string; children: string[]; missingChildren: string[] }[];
	pinnedOrphans?: string[];
	pinnedBrokenLinkNotes?: string[];
}

interface BuiltVault {
	files: Map<string, string>;
	manifest: Manifest;
}

type Generator = {
	REPO_ROOT: string;
	PROFILES: Record<string, number>;
	buildMockVault: (options?: { seed?: number; profile?: string }) => BuiltVault;
	writeMockVault: (options?: {
		seed?: number;
		profile?: string;
		outputDir?: string;
		root?: string;
	}) => { files: Map<string, string>; manifest: Manifest; outputDir: string };
	isPersonalVaultPath: (pathLike: string, env?: Record<string, string | undefined>) => boolean;
	protectedVaultPrefixes: (env?: Record<string, string | undefined>) => string[];
	assertSafeOutputDir: (outputDir: string) => string;
	cleanGeneratedTree: (outputDir: string, root?: string) => boolean;
	runCheck: (options?: { seed?: number }) => { summary: string; manifest: Manifest };
	main: (argv?: string[], env?: Record<string, string | undefined>) => void;
	GeneratorError: new (message: string) => Error;
};

const generator = rawGenerator as unknown as Generator;
const REPO_ROOT_FROM_TEST = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT_PATH = join(REPO_ROOT_FROM_TEST, 'scripts', 'generate-mock-vault.mjs');

const temps: string[] = [];
function tempDir(prefix = 'sgh-mock-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Recursively reads a written tree as POSIX relative path -> content. */
function walkTree(root: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else out.set(relative(root, full).split('\\').join('/'), readFileSync(full, 'utf8'));
		}
	};
	walk(root);
	return out;
}

interface LinkScan {
	pairs: Set<string>;
	brokenOccurrences: number;
	outgoing: Map<string, Set<string>>;
	incoming: Map<string, Set<string>>;
}

function linkTarget(content: string): string[] {
	const targets: string[] = [];
	const pattern = /\[\[([^\]|#^\n]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
	for (const match of content.matchAll(pattern)) {
		const raw = (match[1] ?? '').trim();
		if (raw.length > 0) targets.push(raw);
	}
	return targets;
}

function scanLinks(files: Map<string, string>): LinkScan {
	const byBasename = new Map<string, string>();
	for (const path of files.keys()) {
		const base = path.split('/').pop()?.replace(/\.md$/, '') ?? path;
		byBasename.set(base, path);
	}
	const pairs = new Set<string>();
	const outgoing = new Map<string, Set<string>>();
	const incoming = new Map<string, Set<string>>();
	for (const path of files.keys()) {
		outgoing.set(path, new Set());
		incoming.set(path, new Set());
	}
	let brokenOccurrences = 0;
	for (const [path, content] of files) {
		for (const target of linkTarget(content)) {
			const asPath = target.endsWith('.md') ? target : `${target}.md`;
			const resolved = files.get(asPath) !== undefined ? asPath : byBasename.get(target.split('/').pop() ?? target);
			if (resolved === undefined) {
				brokenOccurrences += 1;
				continue;
			}
			pairs.add(`${path}\u0000${resolved}`);
			outgoing.get(path)?.add(resolved);
			incoming.get(resolved)?.add(path);
		}
	}
	return { pairs, brokenOccurrences, outgoing, incoming };
}

function recountCounts(files: Map<string, string>) {
	const scan = scanLinks(files);
	const orphans = [...files.keys()].filter(
		(path) => (scan.outgoing.get(path)?.size ?? 0) === 0 && (scan.incoming.get(path)?.size ?? 0) === 0,
	);
	let asymmetricLinks = 0;
	for (const pair of scan.pairs) {
		const [a, b] = pair.split('\u0000') as [string, string];
		if (a !== b && !scan.pairs.has(`${b}\u0000${a}`)) asymmetricLinks += 1;
	}
	const chainSkipPairs = new Set<string>();
	for (const pair of scan.pairs) {
		const [a, c] = pair.split('\u0000') as [string, string];
		if (a === c) continue;
		for (const b of scan.outgoing.get(a) ?? []) {
			if (b !== a && b !== c && scan.pairs.has(`${b}\u0000${c}`)) chainSkipPairs.add(pair);
		}
	}
	let scalarTagNotes = 0;
	let flowTagNotes = 0;
	let listTagNotes = 0;
	let absentFrontmatterNotes = 0;
	let unparseableFrontmatterNotes = 0;
	for (const content of files.values()) {
		if (!content.startsWith('---\n')) {
			absentFrontmatterNotes += 1;
			continue;
		}
		const block = content.slice(4).split('\n---\n')[0] ?? '';
		if (/^tags:\s*\[[^\]\n]*$/m.test(block)) unparseableFrontmatterNotes += 1;
		else if (/^tags:\s*\[/m.test(block)) flowTagNotes += 1;
		else if (/^tags:\s*$/m.test(block)) listTagNotes += 1;
		else if (/^tags:\s*\S/m.test(block)) scalarTagNotes += 1;
	}
	return {
		notes: files.size,
		orphans: orphans.length,
		brokenLinks: scan.brokenOccurrences,
		asymmetricLinks,
		chainSkips: chainSkipPairs.size,
		scalarTagNotes,
		flowTagNotes,
		listTagNotes,
		absentFrontmatterNotes,
		unparseableFrontmatterNotes,
		scan,
		orphanPaths: orphans,
	};
}

function frontmatterTags(content: string): string[] {
	if (!content.startsWith('---\n')) return [];
	const block = content.slice(4).split('\n---\n')[0] ?? '';
	const tags: string[] = [];
	const lines = block.split('\n');
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? '';
		const flow = /^tags:\s*\[(.*)\]\s*$/.exec(line);
		if (flow !== null) {
			for (const part of (flow[1] ?? '').split(',')) {
				const value = part.trim();
				if (value.length > 0) tags.push(value);
			}
			continue;
		}
		const scalar = /^tags:\s*(\S.*)$/.exec(line);
		if (scalar !== null) {
			for (const part of (scalar[1] ?? '').split(/[,\s]+/)) if (part.length > 0) tags.push(part);
			continue;
		}
		if (/^tags:\s*$/.test(line)) {
			for (let j = i + 1; j < lines.length; j += 1) {
				const item = /^\s+-\s+(\S+)\s*$/.exec(lines[j] ?? '');
				if (item === null) break;
				tags.push(item[1] ?? '');
			}
		}
	}
	return tags;
}

function carriesTag(content: string, tag: string): boolean {
	if (frontmatterTags(content).includes(tag)) return true;
	const hashtags = content.match(/#([A-Za-z0-9_/-]+)/g) ?? [];
	return hashtags.some((value) => value === `#${tag}` || value.startsWith(`#${tag}/`));
}

function upTargetBase(content: string): string | null {
	const match = /^up:\s*"?\[\[([^\]|]+)\]\]?"?/m.exec(content);
	if (match === null) return null;
	return (match[1] ?? '').trim().split('/').pop() ?? null;
}

describe('seeded mock-vault generator determinism (Test 1)', () => {
	it('generates deep-equal trees twice and manifest counts match the files written', () => {
		const first = generator.buildMockVault({ seed: 42, profile: 'small' });
		const second = generator.buildMockVault({ seed: 42, profile: 'small' });
		expect([...second.files.entries()]).toEqual([...first.files.entries()]);
		expect(second.manifest).toEqual(first.manifest);

		const dirA = tempDir('sgh-mock-a-');
		const dirB = tempDir('sgh-mock-b-');
		const writtenA = generator.writeMockVault({ seed: 42, profile: 'small', outputDir: dirA });
		generator.writeMockVault({ seed: 42, profile: 'small', outputDir: dirB });
		const treeA = walkTree(dirA);
		const treeB = walkTree(dirB);
		expect([...treeB.entries()].sort()).toEqual([...treeA.entries()].sort());

		const noteFiles = new Map([...treeA.entries()].filter(([path]) => path.endsWith('.md')));
		const manifestOnDisk = JSON.parse(treeA.get('manifest.json') ?? '{}') as Manifest;
		expect(manifestOnDisk).toEqual(writtenA.manifest);
		const recount = recountCounts(noteFiles);
		for (const key of [
			'notes',
			'orphans',
			'brokenLinks',
			'asymmetricLinks',
			'chainSkips',
			'scalarTagNotes',
			'flowTagNotes',
			'listTagNotes',
			'absentFrontmatterNotes',
			'unparseableFrontmatterNotes',
		] as const) {
			expect(manifestOnDisk.counts[key], `manifest count ${key}`).toBe(recount[key]);
		}
		expect(manifestOnDisk.noteCount).toBe(200);
		expect(recount.orphans).toBeGreaterThan(0);
		expect(recount.brokenLinks).toBeGreaterThan(0);
		expect(recount.scalarTagNotes).toBeGreaterThan(0);
		expect(recount.flowTagNotes).toBeGreaterThan(0);
		expect(recount.absentFrontmatterNotes).toBeGreaterThan(0);
		expect(recount.unparseableFrontmatterNotes).toBeGreaterThan(0);
		// Seeded, not constant: a different seed changes the tree.
		const other = generator.buildMockVault({ seed: 43, profile: 'small' });
		expect([...other.files.values()]).not.toEqual([...first.files.values()]);
	});

	it('pins the hierarchy cycle, sinks and tag-parent fixtures so a walk finds them', () => {
		const { files } = generator.buildMockVault({ seed: 42, profile: 'small' });
		const manifest = JSON.parse(JSON.stringify(generator.buildMockVault({ seed: 42, profile: 'small' }).manifest)) as Manifest;
		expect(manifest.pinnedCycle).toHaveLength(3);
		expect(manifest.pinnedSinks).toHaveLength(2);
		expect(manifest.counts['cycleNotes']).toBe(3);
		expect(manifest.counts['sinkNotes']).toBe(2);

		// Hierarchy cycle: each pinned note's frontmatter `up` is the next pinned note.
		const cycleBases = manifest.pinnedCycle.map((path) => path.split('/').pop()?.replace(/\.md$/, ''));
		manifest.pinnedCycle.forEach((path, index) => {
			const content = files.get(path) ?? '';
			expect(upTargetBase(content), `cycle up for ${path}`).toBe(cycleBases[(index + 1) % 3]);
		});

		const recount = recountCounts(files);
		for (const sink of manifest.pinnedSinks) {
			expect(recount.scan.outgoing.get(sink)?.size ?? 0, `sink ${sink} outgoing`).toBe(0);
			expect(recount.scan.incoming.get(sink)?.size ?? 0, `sink ${sink} incoming`).toBeGreaterThanOrEqual(2);
		}

		let missingTotal = 0;
		for (const fixture of manifest.pinnedTagParents) {
			const parentContent = files.get(fixture.parent) ?? '';
			expect(frontmatterTags(parentContent), `parent ${fixture.parent} frontmatter tag`).toContain(fixture.tag);
			const parentBase = fixture.parent.split('/').pop()?.replace(/\.md$/, '');
			const actualMissing: string[] = [];
			for (const child of fixture.children) {
				const childContent = files.get(child) ?? '';
				expect(upTargetBase(childContent), `child ${child} up`).toBe(parentBase);
				if (!carriesTag(childContent, fixture.tag)) actualMissing.push(child);
			}
			expect(actualMissing.sort(), `missing children of ${fixture.parent}`).toEqual([...fixture.missingChildren].sort());
			missingTotal += fixture.missingChildren.length;
		}
		expect(manifest.counts['tagsMissingChildren']).toBe(missingTotal);
		expect(missingTotal).toBeGreaterThan(0);
	});
});

describe('profiles (Test 2, incl. LARGE smoke evidence leg)', () => {
	it('small is a prefix-deterministic subset of large for the first 100 notes', () => {
		const small = generator.buildMockVault({ seed: 42, profile: 'small' });
		const large = generator.buildMockVault({ seed: 42, profile: 'large' });
		for (let i = 0; i < 100; i += 1) {
			const suffix = `note-${String(i).padStart(4, '0')}.md`;
			const path = [...small.files.keys()].find((candidate) => candidate.endsWith(suffix));
			expect(path, `small path for ${suffix}`).toBeDefined();
			expect(large.files.get(path ?? ''), `large byte-identical ${suffix}`).toBe(small.files.get(path ?? ''));
		}
	});

	it('LARGE smoke: exactly 10000 notes and manifest totals match the written files', () => {
		const dir = tempDir('sgh-mock-large-');
		const written = generator.writeMockVault({ seed: 42, profile: 'large', outputDir: dir });
		expect(written.manifest.noteCount).toBe(10000);
		expect(written.files.size).toBe(10000);
		const tree = walkTree(dir);
		const mdFiles = [...tree.keys()].filter((path) => path.endsWith('.md'));
		expect(mdFiles).toHaveLength(10000);
		expect(tree.has('manifest.json')).toBe(true);
		const recount = recountCounts(new Map(mdFiles.map((path) => [path, tree.get(path) ?? ''])));
		expect(written.manifest.counts['notes']).toBe(recount.notes);
		expect(written.manifest.counts['orphans']).toBe(recount.orphans);
		expect(written.manifest.counts['brokenLinks']).toBe(recount.brokenLinks);
		expect(written.manifest.counts['asymmetricLinks']).toBe(recount.asymmetricLinks);
		expect(written.manifest.counts['chainSkips']).toBe(recount.chainSkips);
	}, 180_000);
});

describe('protected-vault guard and clean scope (Test 3, T-08-13)', () => {
	// Platform-native absolute path: the guard resolves through node:path first,
	// so a Windows-style literal would not be absolute on macOS/Linux CI.
	const PROTECTED = join(tmpdir(), 'Protected Vault');
	const env = { SGH_PROTECTED_VAULT_PATHS: PROTECTED };
	const withEnv = <T>(run: () => T): T => {
		const previous = process.env.SGH_PROTECTED_VAULT_PATHS;
		process.env.SGH_PROTECTED_VAULT_PATHS = PROTECTED;
		try {
			return run();
		} finally {
			if (previous === undefined) delete process.env.SGH_PROTECTED_VAULT_PATHS;
			else process.env.SGH_PROTECTED_VAULT_PATHS = previous;
		}
	};

	it('recognizes a configured protected-vault prefix case- and separator-insensitively', () => {
		expect(generator.isPersonalVaultPath(join(PROTECTED, 'mock'), env)).toBe(true);
		expect(generator.isPersonalVaultPath(join(PROTECTED, 'mock').toUpperCase(), env)).toBe(true);
		expect(generator.isPersonalVaultPath(join(PROTECTED, 'mock').replace(/\//g, '\\'), env)).toBe(true);
		expect(generator.isPersonalVaultPath(join(REPO_ROOT_FROM_TEST, 'test-vault', 'mock'), env)).toBe(false);
		// Unconfigured environment: nothing is protected by name, so the guard is inert.
		expect(generator.isPersonalVaultPath(PROTECTED, {})).toBe(false);
		expect(generator.protectedVaultPrefixes({})).toEqual([]);
	});

	it('refuses trailing-dot and trailing-space spellings of a protected vault', () => {
		withEnv(() => {
			expect(generator.isPersonalVaultPath(`${PROTECTED}.${sep}mock`)).toBe(true);
			expect(generator.isPersonalVaultPath(`${PROTECTED} ${sep}mock`)).toBe(true);
			expect(() => generator.assertSafeOutputDir(`${PROTECTED}.${sep}mock`)).toThrow(/protected/i);
			expect(() => generator.assertSafeOutputDir(`${PROTECTED} ${sep}mock`)).toThrow(/protected/i);
		});
	});

	it('clean refuses a symlink inside test-vault/mock that points outside it', () => {
		const root = tempDir('sgh-clean-link-');
		const mockDir = join(root, 'test-vault', 'mock');
		const outside = join(root, 'outside');
		mkdirSync(mockDir, { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, 'keep.md'), 'keep\n');
		symlinkSync(outside, join(mockDir, 'link'), 'junction');
		expect(generator.cleanGeneratedTree(join(mockDir, 'link'), root)).toBe(false);
		expect(readFileSync(join(outside, 'keep.md'), 'utf8')).toBe('keep\n');
	});

	it('hard-refuses any OUTPUT_DIR under a configured protected vault with zero filesystem effects', () => {
		withEnv(() => {
			const protectedDir = join(PROTECTED, 'sgh-mock-must-not-exist');
			const before = existsSync(protectedDir);
			expect(() => generator.assertSafeOutputDir(protectedDir)).toThrow(/protected/i);
			expect(() => generator.writeMockVault({ seed: 42, profile: 'small', outputDir: protectedDir })).toThrow(/protected/i);
			expect(existsSync(protectedDir)).toBe(before);

			const result = spawnSync(process.execPath, [SCRIPT_PATH], {
				encoding: 'utf8',
				env: {
					...process.env,
					OUTPUT_DIR: protectedDir,
					MOCK_PROFILE: 'small',
					MOCK_SEED: '42',
					SGH_PROTECTED_VAULT_PATHS: PROTECTED,
				},
			});
			expect(result.status).not.toBe(0);
			expect(`${result.stderr}${result.stdout}`).toMatch(/protected/i);
			expect(existsSync(protectedDir)).toBe(before);
		});
	});

	it('clean only ever removes inside test-vault/mock', () => {
		const root = tempDir('sgh-clean-root-');
		const mockDir = join(root, 'test-vault', 'mock');
		mkdirSync(mockDir, { recursive: true });
		writeFileSync(join(mockDir, 'stale.md'), 'stale\n');
		writeFileSync(join(root, 'test-vault', 'keep.md'), 'keep\n');
		writeFileSync(join(root, 'outside.md'), 'outside\n');

		expect(generator.cleanGeneratedTree(join(root, 'test-vault'), root)).toBe(false);
		expect(generator.cleanGeneratedTree(root, root)).toBe(false);
		expect(existsSync(join(mockDir, 'stale.md'))).toBe(true);

		expect(generator.cleanGeneratedTree(mockDir, root)).toBe(true);
		expect(existsSync(mockDir)).toBe(false);
		expect(readFileSync(join(root, 'test-vault', 'keep.md'), 'utf8')).toBe('keep\n');
		expect(readFileSync(join(root, 'outside.md'), 'utf8')).toBe('outside\n');
	});

	it('--check exits 0, prints a one-line summary and writes nothing into the repo', () => {
		const mockDir = join(REPO_ROOT_FROM_TEST, 'test-vault', 'mock');
		const before = existsSync(mockDir)
			? [...walkTree(mockDir).entries()].sort()
			: null;
		const result = spawnSync(process.execPath, [SCRIPT_PATH, '--check'], {
			encoding: 'utf8',
			cwd: REPO_ROOT_FROM_TEST,
		});
		expect(result.status, result.stderr).toBe(0);
		const lines = (result.stdout.trim().split('\n').filter(Boolean));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/mock-vault check ok/);
		const after = existsSync(mockDir) ? [...walkTree(mockDir).entries()].sort() : null;
		expect(after).toEqual(before);
		expect(statSync(SCRIPT_PATH).isFile()).toBe(true);
	});
});

describe('in-process CLI entry points', () => {
	it('runCheck double-generates, recounts the written temp tree and prints the summary', () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			const result = generator.runCheck({ seed: 7 });
			expect(result.summary).toMatch(
				/^mock-vault check ok: profile=small seed=7 notes=\d+ orphans=\d+ brokenLinks=\d+ asymmetricLinks=\d+ chainSkips=\d+$/,
			);
			expect(result.manifest.seed).toBe(7);
			expect(log).toHaveBeenCalledWith(result.summary);
		} finally {
			log.mockRestore();
		}
	});

	it('main --check routes through runCheck with the env seed', () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			generator.main(['--check'], { MOCK_SEED: '11' });
			expect(log).toHaveBeenCalledWith(expect.stringContaining('seed=11'));
		} finally {
			log.mockRestore();
		}
	});

	it('main writes the vault to OUTPUT_DIR and prints the written summary', () => {
		const outputDir = join(tempDir(), 'vault');
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			generator.main([], { MOCK_PROFILE: 'small', MOCK_SEED: '5', OUTPUT_DIR: outputDir });
			expect(log).toHaveBeenCalledWith(
				expect.stringMatching(/^mock vault written: profile=small seed=5 notes=\d+ outputDir=/),
			);
			expect(existsSync(join(outputDir, 'manifest.json'))).toBe(true);
		} finally {
			log.mockRestore();
		}
	});

	it('main rejects an invalid MOCK_SEED with a named GeneratorError', () => {
		expect(() => generator.main([], { MOCK_SEED: 'nope' })).toThrow(generator.GeneratorError);
		expect(() => generator.main([], { MOCK_SEED: '-1' })).toThrow(/Invalid MOCK_SEED/);
	});
});
