// Deterministic seeded mock-vault generator for the M1 gate (ROADMAP SC5 split
// leg: LARGE profile manifest-verification in tests/scripts, headless SMALL
// cycle in tests/integration, real-window leg as human UAT). Zero dependencies
// beyond node builtins; scripts must not import drifting src/ internals, so
// the mulberry32 PRNG is copied standalone below (pattern:
// src/core/analysis/random.ts). The old Math.random/faker script is
// deliberately NOT revived (P8-9): the same seed + profile always generates a
// deep-equal tree, and generation is prefix-deterministic - link targets are
// block-local or forward-offset, never drawn from a range sized by the total
// note count, so the first N notes of `large` are byte-identical to `small`.
//
// Safety (T-08-13): any OUTPUT_DIR under a protected vault is hard-refused
// before any filesystem effect, and the clean step only ever removes a tree
// inside <repo>/test-vault/mock. Protected vault roots are LOCAL configuration
// (the SGH_PROTECTED_VAULT_PATHS env var, semicolon-separated) - personal paths
// are never committed. Paths resolve from this script's location, never
// process.cwd().
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Repository root: the directory above scripts/. Never process.cwd(). */
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

/** Profiles: env MOCK_PROFILE selects one; `small` is the CI/fast default. */
export const PROFILES = Object.freeze({ small: 200, large: 10000 });

/** The ~10 topic folders: dense intra-topic blocks give Louvain/MOC clusters. */
export const TOPICS = Object.freeze([
	'astronomy',
	'biology',
	'chemistry',
	'history',
	'linguistics',
	'mathematics',
	'music',
	'physics',
	'geography',
	'philosophy',
]);

export class GeneratorError extends Error {
	constructor(message) {
		super(message);
		this.name = 'GeneratorError';
	}
}

/**
 * mulberry32 (standalone copy of the src/core/analysis/random.ts pattern):
 * the same seed yields the same sequence, always. One instance per stream.
 */
export function mulberry32(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Protected vault roots, from the SGH_PROTECTED_VAULT_PATHS env var
 * (semicolon-separated). Local configuration only: personal paths are never
 * committed to the repository.
 */
export function protectedVaultPrefixes(env = process.env) {
	return String(env.SGH_PROTECTED_VAULT_PATHS ?? '')
		.split(';')
		.map((entry) => normalizeForGuard(entry))
		.filter((entry) => entry.length > 0);
}

function normalizeForGuard(pathLike) {
	// Windows ignores trailing dots/spaces per segment, so `Vault.` and
	// `Vault ` name the same directory: strip them before comparing.
	return String(pathLike)
		.replace(/\\/g, '/')
		.split('/')
		.map((segment) => (segment === '.' || segment === '..' ? segment : segment.replace(/[. ]+$/, '')))
		.join('/')
		.replace(/\/+$/, '')
		.toLowerCase();
}

/** The real path when it exists (resolves symlinks/junctions and 8.3 names), else the input. */
function realIfExists(pathLike) {
	try {
		return existsSync(pathLike) ? realpathSync(pathLike) : pathLike;
	} catch {
		return pathLike;
	}
}

/** True when a path is a protected vault root or lives underneath one. */
export function isPersonalVaultPath(pathLike, env = process.env) {
	const normalized = normalizeForGuard(pathLike);
	return protectedVaultPrefixes(env).some(
		(prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
	);
}

/**
 * Resolves an output directory and hard-refuses the personal vault before any
 * filesystem effect (T-08-13). Returns the resolved absolute path.
 */
export function assertSafeOutputDir(outputDir) {
	if (typeof outputDir !== 'string' || outputDir.length === 0) {
		throw new GeneratorError('OUTPUT_DIR must be a non-empty path');
	}
	const resolved = realIfExists(path.resolve(outputDir));
	if (isPersonalVaultPath(resolved)) {
		throw new GeneratorError(
			`Refusing OUTPUT_DIR under a protected vault (${resolved}): the generator never writes to a protected vault`,
		);
	}
	return resolved;
}

function isInsideOrEqual(parent, child) {
	const rel = path.relative(parent, child);
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The only clean step: removes the tree only when it sits inside
 * <root>/test-vault/mock (that directory itself included). Any other target -
 * including the personal vault - is refused by returning false untouched.
 */
export function cleanGeneratedTree(outputDir, root = REPO_ROOT) {
	const resolved = realIfExists(path.resolve(outputDir));
	if (isPersonalVaultPath(resolved)) return false;
	const mockRoot = realIfExists(path.resolve(root, 'test-vault', 'mock'));
	if (!isInsideOrEqual(mockRoot, resolved)) return false;
	rmSync(resolved, { recursive: true, force: true });
	return true;
}

const pad4 = (index) => String(index).padStart(4, '0');
const BLOCK_SIZE = 20;

/** Fixed topic assignment: blocks of 20 consecutive notes share a topic folder. */
function topicFor(index) {
	return TOPICS[Math.floor(index / BLOCK_SIZE) % TOPICS.length];
}

function pathFor(index) {
	return `notes/${topicFor(index)}/note-${pad4(index)}.md`;
}

function baseFor(index) {
	return `note-${pad4(index)}`;
}

/** Renders one wikilink: path form every third target, unique basename otherwise. */
function linkFor(targetIndex) {
	if (targetIndex % 3 === 0) return `notes/${topicFor(targetIndex)}/${baseFor(targetIndex)}`;
	return baseFor(targetIndex);
}

function frontmatterBlock(lines) {
	return `---\n${lines.join('\n')}\n---\n\n`;
}

function tagsLines(variant, tag) {
	if (variant === 'list') return ['tags:', `  - ${tag}`];
	if (variant === 'scalar') return [`tags: ${tag}`];
	if (variant === 'flow') return [`tags: [${tag}]`];
	return [];
}

function bodyFor(index, targetIndexes, brokenTexts = []) {
	const lines = [`# ${baseFor(index)}`, '', `Mock note ${index} (${topicFor(index)}).`];
	const links = targetIndexes.map((target) => `- [[${linkFor(target)}]]`);
	for (const broken of brokenTexts) links.push(`- [[${broken}]]`);
	if (links.length > 0) lines.push('', ...links);
	return `${lines.join('\n')}\n`;
}

/**
 * The scan-derived defect counts. Definitions (pinned by the generator test,
 * which recounts independently from the written files):
 * - orphans: zero outgoing AND zero incoming resolved wikilinks;
 * - brokenLinks: unresolved wikilink occurrences;
 * - asymmetricLinks: unique resolved directed pairs a->b (a != b) with no b->a;
 * - chainSkips: unique resolved pairs a->c where some b has a->b and b->c;
 * - frontmatter classes by the tags line shape inside the --- block;
 *   unparseable is exactly an unclosed flow `tags: [` line.
 */
function scanCounts(files) {
	const byBasename = new Map();
	for (const filePath of files.keys()) {
		byBasename.set(filePath.split('/').pop().replace(/\.md$/, ''), filePath);
	}
	const pairs = new Set();
	const outgoing = new Map();
	const incoming = new Map();
	for (const filePath of files.keys()) {
		outgoing.set(filePath, new Set());
		incoming.set(filePath, new Set());
	}
	let brokenLinks = 0;
	const brokenSources = new Set();
	const pattern = /\[\[([^\]|#^\n]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
	for (const [filePath, content] of files) {
		for (const match of content.matchAll(pattern)) {
			const raw = (match[1] ?? '').trim();
			if (raw.length === 0) continue;
			const asPath = raw.endsWith('.md') ? raw : `${raw}.md`;
			const resolved = files.has(asPath) ? asPath : byBasename.get(raw.split('/').pop());
			if (resolved === undefined) {
				brokenLinks += 1;
				brokenSources.add(filePath);
				continue;
			}
			pairs.add(`${filePath}\u0000${resolved}`);
			outgoing.get(filePath).add(resolved);
			incoming.get(resolved).add(filePath);
		}
	}
	const orphans = [...files.keys()].filter(
		(filePath) => outgoing.get(filePath).size === 0 && incoming.get(filePath).size === 0,
	);
	let asymmetricLinks = 0;
	for (const pair of pairs) {
		const [a, b] = pair.split('\u0000');
		if (a !== b && !pairs.has(`${b}\u0000${a}`)) asymmetricLinks += 1;
	}
	const chainSkipPairs = new Set();
	for (const pair of pairs) {
		const [a, c] = pair.split('\u0000');
		if (a === c) continue;
		for (const b of outgoing.get(a)) {
			if (b !== a && b !== c && pairs.has(`${b}\u0000${c}`)) chainSkipPairs.add(pair);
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
		orphans,
		brokenSources,
		counts: {
			notes: files.size,
			orphans: orphans.length,
			brokenLinks,
			asymmetricLinks,
			chainSkips: chainSkipPairs.size,
			scalarTagNotes,
			flowTagNotes,
			listTagNotes,
			absentFrontmatterNotes,
			unparseableFrontmatterNotes,
		},
	};
}

/**
 * Builds the whole vault in memory: Map of POSIX relative path -> content plus
 * the manifest. Pinned fixtures occupy indices 0-20 in every profile (hence
 * also in the prefix): a 3-note hierarchy cycle (0-2), 2 sinks (3-4), tag
 * parent A with 5 children at 0.8 coverage (5; children 6-10, missing 10) and
 * tag parent B at 0.6 coverage (11; children 12-16, missing 15-16), one
 * unparseable-frontmatter note (17), and scalar/flow/absent exemplars
 * (18/19/20). Seeded orphans (~2% per-note draw) and a broken link on every
 * 100th note from index 50 (1% of notes) are injected beyond the pins.
 */
export function buildMockVault({ seed = 42, profile = 'small' } = {}) {
	const noteCount = PROFILES[profile];
	if (noteCount === undefined) {
		throw new GeneratorError(`Unknown MOCK_PROFILE "${profile}": expected one of ${Object.keys(PROFILES).join(', ')}`);
	}
	const numericSeed = Math.floor(Number(seed));
	if (!Number.isFinite(numericSeed) || numericSeed < 0) {
		throw new GeneratorError(`Invalid seed ${JSON.stringify(seed)}: expected a non-negative integer`);
	}

	const rngOrphans = mulberry32((numericSeed ^ 0x27d4eb2f) >>> 0);
	const orphanIndexes = new Set();
	for (let i = 0; i < noteCount; i += 1) {
		const draw = rngOrphans();
		if (i >= 21 && draw < 0.02) orphanIndexes.add(i);
	}
	const rngFrontmatter = mulberry32((numericSeed ^ 0x9e3779b9) >>> 0);
	const rngLinks = mulberry32(numericSeed);

	const tagParentAChildren = [6, 7, 8, 9, 10];
	const tagParentBChildren = [12, 13, 14, 15, 16];

	function randomTargets(index) {
		const targets = [];
		const seen = new Set();
		const blockStart = Math.floor(index / BLOCK_SIZE) * BLOCK_SIZE;
		const blockLength = Math.min(BLOCK_SIZE, noteCount - blockStart);
		if (blockLength > 1) {
			let offset = 1 + Math.floor(rngLinks() * (blockLength - 1));
			for (let tries = 0; tries < blockLength; tries += 1) {
				const candidate = blockStart + ((index - blockStart + offset) % blockLength);
				if (candidate !== index && !orphanIndexes.has(candidate)) {
					seen.add(candidate);
					targets.push(candidate);
					break;
				}
				offset += 1;
			}
		}
		const forward = index + BLOCK_SIZE;
		if (forward < noteCount && !orphanIndexes.has(forward) && !seen.has(forward)) {
			seen.add(forward);
			targets.push(forward);
		}
		if (rngLinks() < 0.35 && blockLength > 1) {
			let offset = 1 + Math.floor(rngLinks() * (blockLength - 1));
			for (let tries = 0; tries < blockLength; tries += 1) {
				const candidate = blockStart + ((index - blockStart + offset) % blockLength);
				if (candidate !== index && !orphanIndexes.has(candidate) && !seen.has(candidate)) {
					seen.add(candidate);
					targets.push(candidate);
					break;
				}
				offset += 1;
			}
		}
		if (rngLinks() < 0.5) {
			const next = index + 1;
			if (next < noteCount && !orphanIndexes.has(next) && !seen.has(next)) {
				seen.add(next);
				targets.push(next);
			}
		}
		return targets;
	}

	function pinnedContent(index) {
		const up = (target) => `up: "[[${baseFor(target)}]]"`;
		if (index <= 2) {
			// Hierarchy cycle 0->1->2->0 plus body links into both sinks.
			return frontmatterBlock([up((index + 1) % 3)]) + bodyFor(index, [3, 4, ...(index < 2 ? [index + 1] : [])]);
		}
		if (index === 3 || index === 4) {
			// Sinks: tagged, linked to by the cycle notes, zero outgoing links.
			return frontmatterBlock(tagsLines('list', 'sink')) + bodyFor(index, []);
		}
		if (index === 5) return frontmatterBlock(tagsLines('list', 'chemistry')) + bodyFor(index, [6, 7]);
		if (index === 11) return frontmatterBlock(tagsLines('list', 'biology')) + bodyFor(index, [12, 13]);
		if (index >= 6 && index <= 10) {
			const variant = ['list', 'scalar', 'flow', 'list', 'flow'][index - 6];
			const tag = index === 10 ? 'hub' : 'chemistry';
			return frontmatterBlock([up(5), ...tagsLines(variant, tag)]) + bodyFor(index, []);
		}
		if (index >= 12 && index <= 16) {
			const variant = ['list', 'scalar', 'flow', 'list', 'scalar'][index - 12];
			const tag = index >= 15 ? 'hub' : 'biology';
			return frontmatterBlock([up(11), ...tagsLines(variant, tag)]) + bodyFor(index, []);
		}
		if (index === 17) {
			// Unparseable frontmatter: an unclosed flow list. Downstream repair
			// tooling must refuse this note, never corrupt it.
			return frontmatterBlock(['tags: [broken-frontmatter']) + bodyFor(index, [18]);
		}
		if (index === 18) return frontmatterBlock(tagsLines('scalar', 'astronomy')) + bodyFor(index, [19]);
		if (index === 19) return frontmatterBlock(tagsLines('flow', 'astronomy')) + bodyFor(index, [20]);
		if (index === 20) return bodyFor(index, orphanIndexes.has(21) ? [] : [21]);
		return null;
	}

	const files = new Map();
	for (let i = 0; i < noteCount; i += 1) {
		const pinned = pinnedContent(i);
		if (pinned !== null) {
			// Keep the frontmatter stream aligned across profiles: pinned notes
			// still consume their per-note draw (their content ignores it).
			rngFrontmatter();
			files.set(pathFor(i), pinned);
			continue;
		}
		const variantDraw = rngFrontmatter();
		if (orphanIndexes.has(i)) {
			const head = variantDraw < 0.25 ? '' : frontmatterBlock(tagsLines('list', topicFor(i)));
			files.set(pathFor(i), head + bodyFor(i, []));
			continue;
		}
		const variant = variantDraw < 0.25 ? 'absent' : variantDraw < 0.55 ? 'list' : variantDraw < 0.75 ? 'scalar' : variantDraw < 0.9 ? 'flow' : 'none';
		let head = '';
		if (variant !== 'absent') {
			const lines = [];
			const parent = i - BLOCK_SIZE;
			if (
				variant !== 'none' &&
				i >= 40 &&
				parent !== 5 &&
				parent !== 11 &&
				!orphanIndexes.has(parent) &&
				rngFrontmatter() < 0.25
			) {
				lines.push(`up: "[[${baseFor(parent)}]]"`);
			}
			if (variant === 'none') lines.push('mock: true');
			else lines.push(...tagsLines(variant, topicFor(i)));
			head = frontmatterBlock(lines);
		}
		const broken = i >= 21 && i % 100 === 50 ? [`missing-note-${pad4(i)}`] : [];
		files.set(pathFor(i), head + bodyFor(i, randomTargets(i), broken));
	}

	const scan = scanCounts(files);
	const manifest = {
		seed: numericSeed,
		profile,
		noteCount,
		topics: [...TOPICS],
		counts: {
			...scan.counts,
			cycleNotes: 3,
			sinkNotes: 2,
			tagsMissingChildren: tagParentAChildren.length - 4 + (tagParentBChildren.length - 3),
		},
		pinnedCycle: [0, 1, 2].map(pathFor),
		pinnedSinks: [3, 4].map(pathFor),
		pinnedTagParents: [
			{
				parent: pathFor(5),
				tag: 'chemistry',
				children: tagParentAChildren.map(pathFor),
				missingChildren: [pathFor(10)],
			},
			{
				parent: pathFor(11),
				tag: 'biology',
				children: tagParentBChildren.map(pathFor),
				missingChildren: [pathFor(15), pathFor(16)],
			},
		],
		pinnedOrphans: scan.orphans,
		pinnedBrokenLinkNotes: [...scan.brokenSources].sort(),
	};
	return { files, manifest };
}

/**
 * Writes a built vault (plus manifest.json) under outputDir. The personal
 * vault guard fires before any filesystem effect; the clean step runs only
 * when the target sits inside test-vault/mock, so writing to a fresh temp
 * directory never deletes anything it did not just create the need for.
 */
export function writeMockVault({ seed = 42, profile = 'small', outputDir, root = REPO_ROOT } = {}) {
	const resolved = assertSafeOutputDir(outputDir);
	const built = buildMockVault({ seed, profile });
	cleanGeneratedTree(resolved, root);
	mkdirSync(resolved, { recursive: true });
	for (const [relativePath, content] of built.files) {
		const target = path.join(resolved, ...relativePath.split('/'));
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, content);
	}
	writeFileSync(path.join(resolved, 'manifest.json'), `${JSON.stringify(built.manifest, null, 2)}\n`);
	return { ...built, outputDir: resolved };
}

function walkTree(root) {
	const out = new Map();
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else out.set(path.relative(root, full).split(path.sep).join('/'), readFileSync(full, 'utf8'));
		}
	};
	walk(root);
	return out;
}

function parseSeed(value, fallback = 42) {
	if (value === undefined || value === '') return fallback;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 0) {
		throw new GeneratorError(`Invalid MOCK_SEED "${value}": expected a non-negative integer`);
	}
	return parsed;
}

/**
 * --check semantics (pinned): builds the SMALL profile twice in memory
 * (deep-equality), writes one copy into a FRESH OS TEMP directory (never the
 * repo, never OUTPUT_DIR), verifies the on-disk manifest counts equal the
 * files actually written, deletes the temp tree, and prints a one-line
 * summary. Writes nothing into the repository working tree.
 */
export function runCheck({ seed = parseSeed(process.env.MOCK_SEED) } = {}) {
	const first = buildMockVault({ seed, profile: 'small' });
	const second = buildMockVault({ seed, profile: 'small' });
	const firstEntries = [...first.files.entries()];
	const secondEntries = [...second.files.entries()];
	if (JSON.stringify(firstEntries) !== JSON.stringify(secondEntries)) {
		throw new GeneratorError('double-generate deep-equality failed for the small profile');
	}
	const tempRoot = mkdtempSync(path.join(tmpdir(), 'sgh-mock-check-'));
	try {
		const outputDir = path.join(tempRoot, 'vault');
		writeMockVault({ seed, profile: 'small', outputDir });
		const tree = walkTree(outputDir);
		const noteFiles = new Map([...tree.entries()].filter(([rel]) => rel.endsWith('.md')));
		const onDisk = JSON.parse(tree.get('manifest.json') ?? '{}');
		const recount = scanCounts(noteFiles).counts;
		for (const key of Object.keys(recount)) {
			if (onDisk.counts?.[key] !== recount[key]) {
				throw new GeneratorError(`manifest count ${key} (${onDisk.counts?.[key]}) != files written (${recount[key]})`);
			}
		}
		const summary = `mock-vault check ok: profile=small seed=${seed} notes=${recount.notes} orphans=${recount.orphans} brokenLinks=${recount.brokenLinks} asymmetricLinks=${recount.asymmetricLinks} chainSkips=${recount.chainSkips}`;
		console.log(summary);
		return { summary, manifest: first.manifest };
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

export function main(argv = process.argv.slice(2), env = process.env) {
	if (argv.includes('--check')) {
		runCheck({ seed: parseSeed(env.MOCK_SEED) });
		return;
	}
	const profile = env.MOCK_PROFILE ?? 'small';
	const seed = parseSeed(env.MOCK_SEED);
	const outputDir = env.OUTPUT_DIR ?? path.join(REPO_ROOT, 'test-vault', 'mock');
	const written = writeMockVault({ seed, profile, outputDir });
	console.log(
		`mock vault written: profile=${profile} seed=${seed} notes=${written.manifest.noteCount} outputDir=${written.outputDir}`,
	);
}

// CLI entry: only when executed directly, never on import.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		main();
	} catch (error) {
		console.error(error.message);
		process.exit(1);
	}
}
