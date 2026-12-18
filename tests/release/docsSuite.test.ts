import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * docsSuite.test.ts - QUA-09 enforcement for the root documentation suite.
 *
 * ARCHITECTURE.md and CONTRIBUTING.md must exist, clear a non-trivial floor and
 * describe the shipped tree: the module list is derived from `readdirSync('src')`
 * at test time, so a new top-level module cannot slip past the document
 * unnoticed, and the firing control proves the checker names a gap instead of
 * certifying every document.
 */

const root = process.cwd();
const architecturePath = join(root, 'ARCHITECTURE.md');
const contributingPath = join(root, 'CONTRIBUTING.md');
const releasingPath = join(root, 'RELEASING.md');

/** A stub must not pass: a real document has several sections and many lines. */
const MIN_HEADINGS = 3;
const MIN_LINES = 40;

/** The `npm run` scripts CONTRIBUTING must document; each is verified against package.json. */
const CONTRIBUTING_SCRIPTS = ['build', 'dev', 'deploy', 'lint', 'test', 'release:check'] as const;

/** Markdown headings (any level) in `doc`. */
function headings(doc: string): string[] {
	return doc.split('\n').filter((line) => /^#{1,6}\s/.test(line));
}

/** Whether `doc` mentions `name` as a whole token (`ai` must not match inside `main`). */
function isMentioned(doc: string, name: string): boolean {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`\\b${escaped}\\b`).test(doc);
}

/**
 * The expected module names `doc` fails to mention. Pure and exported-shaped so
 * the firing control below exercises the exact code path of the real assertion.
 */
function missingModuleNames(doc: string, expected: readonly string[]): string[] {
	return expected.filter((name) => !isMentioned(doc, name));
}

/** Every top-level entry under src/ - the shipped tree, never a hardcoded list. */
function srcTopLevelEntries(): string[] {
	return readdirSync(join(root, 'src')).sort();
}

/** Reads a document that must clear the shared floor. */
function readDocument(path: string, label: string): string {
	expect(existsSync(path), `${label} is missing at the repo root`).toBe(true);
	const doc = readFileSync(path, 'utf8');
	expect(headings(doc).length, `${label} has fewer than ${MIN_HEADINGS} headings`).toBeGreaterThanOrEqual(
		MIN_HEADINGS,
	);
	expect(doc.split('\n').length, `${label} is shorter than ${MIN_LINES} lines`).toBeGreaterThanOrEqual(
		MIN_LINES,
	);
	return doc;
}

describe('docsSuite firing control', () => {
	it('reports every module name missing from a synthetic stub document', () => {
		const synthetic = '# Architecture\n\n## Overview\n\nA stub.\n\n## Notes\n\nNothing else.\n';
		const expected = srcTopLevelEntries();
		expect(missingModuleNames(synthetic, expected)).toEqual(expected);
	});

	it('a document naming one module is still reported for the rest', () => {
		const expected = srcTopLevelEntries();
		const partial = '# Architecture\n\n## Core\n\nThe `core/` module does the work.\n';
		const missing = missingModuleNames(partial, expected);
		expect(missing).not.toContain('core');
		expect(missing).toHaveLength(expected.length - 1);
	});

	it('token matching does not let "main" satisfy the "ai" module', () => {
		expect(isMentioned('the main thread', 'ai')).toBe(false);
		expect(isMentioned('the `ai/` providers', 'ai')).toBe(true);
	});
});

describe('ARCHITECTURE.md', () => {
	it('exists at the repo root and clears the floor', () => {
		readDocument(architecturePath, 'ARCHITECTURE.md');
	});

	it('names every top-level entry under src/, derived at test time', () => {
		readDocument(architecturePath, 'ARCHITECTURE.md');
		const doc = readFileSync(architecturePath, 'utf8');
		expect(missingModuleNames(doc, srcTopLevelEntries())).toEqual([]);
	});

	it('states the compute boundary: worker-side analysis, a light main thread, the port/adapter split', () => {
		readDocument(architecturePath, 'ARCHITECTURE.md');
		const doc = readFileSync(architecturePath, 'utf8');
		expect(doc).toMatch(/worker/i);
		expect(doc).toMatch(/main thread/i);
		expect(doc).toMatch(/heavy|expensive/i);
		expect(doc).toMatch(/port/i);
		expect(doc).toMatch(/adapter/i);
	});
});

describe('CONTRIBUTING.md', () => {
	it('exists at the repo root and clears the floor', () => {
		readDocument(contributingPath, 'CONTRIBUTING.md');
	});

	it('names the real scripts from package.json', () => {
		readDocument(contributingPath, 'CONTRIBUTING.md');
		const doc = readFileSync(contributingPath, 'utf8');
		const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
			scripts: Record<string, string>;
		};
		for (const name of CONTRIBUTING_SCRIPTS) {
			expect(pkg.scripts[name], `package.json lost the "${name}" script`).toBeTypeOf('string');
			expect(doc, `CONTRIBUTING does not document npm run ${name}`).toContain(`npm run ${name}`);
		}
	});

	it('states the test-vault rule, the no-main.js-commit rule and the project credo', () => {
		readDocument(contributingPath, 'CONTRIBUTING.md');
		const doc = readFileSync(contributingPath, 'utf8');
		expect(doc).toMatch(/test-vault/);
		expect(doc).toMatch(/main\.js/);
		expect(doc).toMatch(/(never|do not|don't) commit/i);
		expect(doc).toContain('open-gsd/gsd-core');
		expect(doc).toMatch(/free \*\*forever\*\*/);
		expect(doc).toMatch(/never be for-profit/);
		expect(doc).toMatch(/open source/);
	});

	it('documents integration pin maintenance: re-verification, Dependabot rules', () => {
		readDocument(contributingPath, 'CONTRIBUTING.md');
		const doc = readFileSync(contributingPath, 'utf8');
		for (const integration of ['Datacore', 'Smart Connections', 'Breadcrumbs', 'Obsidian']) {
			expect(doc).toContain(integration);
		}
		expect(doc).toMatch(/Dependabot/i);
		expect(doc).toMatch(/TypeScript 7/);
		expect(doc).toContain('test:scale');
	});
});

describe('RELEASING.md', () => {
	/** The publish checklist sections, in the order a release walks them. */
	const SECTIONS = [
		'Pre-flight',
		'Version and tag',
		'GitHub release',
		'BRAT beta verification',
		'Community directory submission',
		'Rollback',
	] as const;

	/** The exact commands/anchors the checklist must carry - they mirror release.yml. */
	const REQUIRED_STRINGS = [
		'npm run release:check',
		'git tag',
		'git push origin',
		'gh release view',
		'gh attestation verify',
		'BRAT',
		'community.obsidian.md',
		'--draft',
		// Plain `npm version` also tags `v<x.y.z>`, which the release gate rejects.
		'npm version --no-git-tag-version',
	] as const;

	function readReleasing(): string {
		return readDocument(releasingPath, 'RELEASING.md');
	}

	it('exists at the repo root and clears the floor', () => {
		readReleasing();
	});

	it('walks the publish sections in order', () => {
		const doc = readReleasing();
		let cursor = -1;
		for (const section of SECTIONS) {
			const index = doc.indexOf(`## ${section}`);
			expect(index, `RELEASING.md is missing the "${section}" section (or it is out of order)`).toBeGreaterThan(
				cursor,
			);
			cursor = index;
		}
	});

	it('carries the exact release commands and destinations', () => {
		const doc = readReleasing();
		for (const required of REQUIRED_STRINGS) {
			expect(doc, `RELEASING.md does not mention ${required}`).toContain(required);
		}
	});

	it('marks every external step needs_human and checks none off', () => {
		const doc = readReleasing();
		const markers = doc.match(/\bneeds_human\b/g) ?? [];
		expect(markers.length, 'fewer than 6 external steps are labeled needs_human').toBeGreaterThanOrEqual(6);
		// Every step here has an external side effect; a checked box would claim it happened.
		expect(doc, 'an external step is presented as already done').not.toMatch(/\[x\]/i);
	});

	it('covers dependency maintenance and points at the integration pin section', () => {
		const doc = readReleasing();
		expect(doc).toMatch(/Dependabot/i);
		expect(doc).toMatch(/TypeScript 7/);
		expect(doc).toContain('test:scale');
		expect(doc).toContain('integration pin maintenance');
	});
});
