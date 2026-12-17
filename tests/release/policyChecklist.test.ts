import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawPolicy from '../../scripts/check-release-policy.mjs';

type PolicyResult = { ok: boolean; problems: string[] };
type PolicyOptions = { root?: string; requireArtifacts?: boolean };
type Policy = {
	checkReleasePolicy: (options?: PolicyOptions) => PolicyResult;
	ReleasePolicyError: new (file: string, reason: string) => Error;
};

const { checkReleasePolicy } = rawPolicy as unknown as Policy;

const roots: string[] = [];

// The manifest floor is the single source of truth; the fixture states it once.
const FLOOR = '1.13.2';
const VERSION = '1.0.0';

const VALID_MANIFEST = {
	id: 'semantic-graph-healer',
	name: 'Semantic Graph Healer',
	version: VERSION,
	minAppVersion: FLOOR,
	description: 'Diagnoses and repairs structural problems in large knowledge graphs.',
	author: 'lostpeanut09',
	authorUrl: 'https://github.com/lostpeanut09',
	fundingUrl: 'https://github.com/sponsors/lostpeanut09',
	isDesktopOnly: true,
};

const README_LINES = {
	claim: `- \`minAppVersion\`: **${FLOOR}**`,
	aiHeading: '## AI and network use',
	network: 'Nothing leaves this device by default: with no provider configured the plugin makes no network calls.',
	telemetry: 'The plugin collects no telemetry.',
	testVault: 'All development happens in the dedicated `test-vault/` directory.',
	license: 'GPL-3.0-or-later. See LICENSE.',
};

const VALID_README = [
	'# Semantic Graph Healer',
	README_LINES.claim,
	README_LINES.aiHeading,
	README_LINES.network,
	README_LINES.telemetry,
	'## Development',
	README_LINES.testVault,
	'## License',
	README_LINES.license,
].join('\n');

type FixtureFile =
	| 'package.json'
	| 'manifest.json'
	| 'versions.json'
	| 'README.md'
	| 'LICENSE'
	| 'main.js'
	| 'styles.css';
type Fixture = Partial<Record<FixtureFile, string | undefined>>;

function fixture(overrides: Fixture = {}): string {
	const root = mkdtempSync(join(tmpdir(), 'release-policy-'));
	roots.push(root);
	const files: Record<FixtureFile, string | undefined> = {
		'package.json': JSON.stringify({ name: 'semantic-graph-healer', version: VERSION }),
		'manifest.json': JSON.stringify(VALID_MANIFEST),
		'versions.json': JSON.stringify({ [VERSION]: FLOOR }),
		'README.md': VALID_README,
		LICENSE: 'GNU General Public License v3.0 or later',
		'main.js': 'console.log("built");',
		'styles.css': '.sgh-app {}',
		...overrides,
	};
	for (const [file, content] of Object.entries(files)) {
		if (content !== undefined) writeFileSync(join(root, file), content);
	}
	return root;
}

function manifestWith(overrides: Record<string, unknown>): string {
	return JSON.stringify({ ...VALID_MANIFEST, ...overrides });
}

function manifestWithout(field: string): string {
	const copy: Record<string, unknown> = { ...VALID_MANIFEST };
	delete copy[field];
	return JSON.stringify(copy);
}

function problemsFor(overrides: Fixture = {}, options: PolicyOptions = {}): string[] {
	const { problems } = checkReleasePolicy({ root: fixture(overrides), ...options });
	return problems;
}

function joinedProblems(overrides: Fixture = {}): string {
	return problemsFor(overrides).join('\n');
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('release policy: manifest rules', () => {
	it('accepts the valid fixture tree', () => {
		expect(checkReleasePolicy({ root: fixture() })).toEqual({ ok: true, problems: [] });
	});

	it('rejects an id containing "obsidian"', () => {
		const joined = joinedProblems({ 'manifest.json': manifestWith({ id: 'obsidian-healer' }) });
		expect(joined).toMatch(/manifest\.json/);
		expect(joined).toMatch(/id/);
	});

	it('rejects an id that ends with "plugin"', () => {
		expect(joinedProblems({ 'manifest.json': manifestWith({ id: 'healer-plugin' }) })).toMatch(/id/);
	});

	it('rejects an id with uppercase letters', () => {
		expect(joinedProblems({ 'manifest.json': manifestWith({ id: 'Semantic-Graph-Healer' }) })).toMatch(
			/id/,
		);
	});

	it('rejects a name containing "Obsidian"', () => {
		const joined = joinedProblems({ 'manifest.json': manifestWith({ name: 'Obsidian Healer' }) });
		expect(joined).toMatch(/manifest\.json/);
		expect(joined).toMatch(/name/);
	});

	it('rejects a name containing the word "Plugin"', () => {
		expect(joinedProblems({ 'manifest.json': manifestWith({ name: 'Healer Plugin' }) })).toMatch(
			/name/,
		);
	});

	it('rejects a description without a trailing period', () => {
		const joined = joinedProblems({
			'manifest.json': manifestWith({ description: 'No period at the end' }),
		});
		expect(joined).toMatch(/manifest\.json/);
		expect(joined).toMatch(/description/);
	});

	it('rejects a description containing "Obsidian"', () => {
		expect(
			joinedProblems({
				'manifest.json': manifestWith({ description: 'Repairs graphs in Obsidian.' }),
			}),
		).toMatch(/description/);
	});

	it('rejects a description longer than 250 characters', () => {
		const description = `${'a'.repeat(250)}.`;
		expect(joinedProblems({ 'manifest.json': manifestWith({ description }) })).toMatch(
			/description/,
		);
	});

	it('rejects a manifest version that is not strict x.y.z', () => {
		const joined = joinedProblems({
			'manifest.json': manifestWith({ version: '1.0.0-beta.1' }),
		});
		expect(joined).toMatch(/manifest\.json/);
		expect(joined).toMatch(/version/);
	});

	it('rejects a missing isDesktopOnly', () => {
		expect(joinedProblems({ 'manifest.json': manifestWithout('isDesktopOnly') })).toMatch(
			/isDesktopOnly/,
		);
	});

	it('rejects isDesktopOnly false', () => {
		expect(joinedProblems({ 'manifest.json': manifestWith({ isDesktopOnly: false }) })).toMatch(
			/isDesktopOnly/,
		);
	});

	it('rejects an updateURL field', () => {
		const joined = joinedProblems({
			'manifest.json': manifestWith({ updateURL: 'https://example.com/update' }),
		});
		expect(joined).toMatch(/manifest\.json/);
		expect(joined).toMatch(/updateURL/);
	});

	it('rejects an updateEndpoint field', () => {
		expect(
			joinedProblems({ 'manifest.json': manifestWith({ updateEndpoint: 'https://example.com' }) }),
		).toMatch(/updateURL/);
	});

	it('rejects a malformed fundingUrl', () => {
		expect(joinedProblems({ 'manifest.json': manifestWith({ fundingUrl: 'not-a-url' }) })).toMatch(
			/fundingUrl/,
		);
	});

	it('accepts an https fundingUrl', () => {
		const root = fixture({
			'manifest.json': manifestWith({ fundingUrl: 'https://example.com/sponsors' }),
		});
		expect(checkReleasePolicy({ root }).ok).toBe(true);
	});

	it('rejects a versions.json value that disagrees with minAppVersion', () => {
		const joined = joinedProblems({ 'versions.json': JSON.stringify({ [VERSION]: '9.9.9' }) });
		expect(joined).toMatch(/versions\.json/);
	});

	it('rejects a missing LICENSE', () => {
		expect(joinedProblems({ LICENSE: undefined })).toMatch(/LICENSE/);
	});

	it('rejects a LICENSE without a GPL reference', () => {
		expect(joinedProblems({ LICENSE: 'All rights reserved.' })).toMatch(/LICENSE/);
	});

	it('the real repository tree passes the source-level policy', () => {
		expect(checkReleasePolicy({ root: process.cwd(), requireArtifacts: false })).toEqual({
			ok: true,
			problems: [],
		});
	});
});
