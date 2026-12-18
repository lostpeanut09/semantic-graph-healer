import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawPolicy from '../../scripts/check-release-policy.mjs';

type PolicyResult = { ok: boolean; problems: string[] };
type PolicyOptions = { root?: string; requireArtifacts?: boolean };
type ReadmePattern = { id: string; description: string; pattern: RegExp };
type Policy = {
	checkReleasePolicy: (options?: PolicyOptions) => PolicyResult;
	ReleasePolicyError: new (file: string, reason: string) => Error;
	BANNED_MAIN_MARKERS: string[];
	README_REQUIRED_PATTERNS: ReadmePattern[];
};

const policy = rawPolicy as unknown as Policy;
const { checkReleasePolicy } = policy;

// Mirrors the list in checks/phase2-checks.ps1 (Test-BannedSubstrings).
const EXPECTED_BANNED_MARKERS = [
	'telemetry',
	'obfuscate',
	'self-update',
	'updateURL',
	'updateEndpoint',
];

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
	privacyHeading: '## Privacy',
	telemetryNone: 'Telemetry: none - no analytics, no crash reporting, no usage metrics.',
	installationHeading: '## Installation',
	testVault: 'All development happens in the dedicated `test-vault/` directory.',
	license: 'GPL-3.0-or-later. See LICENSE.',
};

const VALID_README = [
	'# Semantic Graph Healer',
	README_LINES.claim,
	README_LINES.aiHeading,
	README_LINES.network,
	README_LINES.telemetry,
	README_LINES.privacyHeading,
	README_LINES.telemetryNone,
	README_LINES.installationHeading,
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

function readmeWithout(line: string): string {
	return VALID_README.split('\n')
		.filter((entry) => entry !== line)
		.join('\n');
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

	it('rejects an id with characters outside lowercase letters and hyphens', () => {
		const joined = joinedProblems({
			'manifest.json': manifestWith({ id: 'semantic_graph healer' }),
		});
		expect(joined).toMatch(/id/);
		expect(joined).toMatch(/letters and hyphens/);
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

	it('accepts the object fundingUrl form when every value is an http(s) URL', () => {
		const root = fixture({
			'manifest.json': manifestWith({
				fundingUrl: {
					'GitHub Sponsors': 'https://github.com/sponsors/lostpeanut09',
					'Buy Me a Coffee': 'https://buymeacoffee.com/lostpeanut09',
				},
			}),
		});
		expect(checkReleasePolicy({ root })).toEqual({ ok: true, problems: [] });
	});

	it('rejects an object fundingUrl with a non-URL value', () => {
		expect(
			joinedProblems({ 'manifest.json': manifestWith({ fundingUrl: { 'Buy Me': 'not-a-url' } }) }),
		).toMatch(/fundingUrl/);
	});

	it('rejects an empty object fundingUrl', () => {
		expect(joinedProblems({ 'manifest.json': manifestWith({ fundingUrl: {} }) })).toMatch(
			/fundingUrl/,
		);
	});

	it('rejects a versions.json value that disagrees with minAppVersion', () => {
		const joined = joinedProblems({ 'versions.json': JSON.stringify({ [VERSION]: '9.9.9' }) });
		expect(joined).toMatch(/versions\.json/);
	});

	it('keeps the original file label on delegated version problems', () => {
		const readme = VALID_README.replace(`**${FLOOR}**`, '**1.13.1**');
		const problems = problemsFor({ 'README.md': readme });
		expect(problems.join('\n')).toMatch(/README\.md/);
		for (const problem of problems) {
			expect(problem.startsWith('versions.json: '), problem).toBe(false);
		}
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

	it('throws a named ReleasePolicyError when manifest.json is missing', () => {
		const root = fixture();
		rmSync(join(root, 'manifest.json'));
		expect(() => checkReleasePolicy({ root })).toThrow(policy.ReleasePolicyError);
		expect(() => checkReleasePolicy({ root })).toThrow(/manifest\.json: file is missing/);
	});
});

describe('release policy: README disclosures', () => {
	it('rejects a README missing the AI/network disclosure', () => {
		const joined = joinedProblems({ 'README.md': readmeWithout(README_LINES.aiHeading) });
		expect(joined).toMatch(/README/);
	});

	it('rejects a README missing the no-telemetry statement', () => {
		const joined = joinedProblems({ 'README.md': readmeWithout(README_LINES.telemetry) });
		expect(joined).toMatch(/README/);
	});

	it('rejects a README missing the GPL reference', () => {
		const joined = joinedProblems({ 'README.md': readmeWithout(README_LINES.license) });
		expect(joined).toMatch(/README/);
	});

	it('rejects a README missing the test-vault statement', () => {
		const joined = joinedProblems({ 'README.md': readmeWithout(README_LINES.testVault) });
		expect(joined).toMatch(/README/);
	});

	it('rejects a README missing the privacy section', () => {
		const joined = joinedProblems({ 'README.md': readmeWithout(README_LINES.privacyHeading) });
		expect(joined).toMatch(/README/);
		expect(joined).toMatch(/privacy/i);
		expect(checkReleasePolicy({ root: fixture({ 'README.md': readmeWithout(README_LINES.privacyHeading) }) }).ok).toBe(false);
	});

	it('rejects a README missing the formal telemetry-none line', () => {
		const joined = joinedProblems({ 'README.md': readmeWithout(README_LINES.telemetryNone) });
		expect(joined).toMatch(/README/);
		expect(joined).toMatch(/telemetry/i);
	});

	it('rejects a README missing the installation section', () => {
		const joined = joinedProblems({ 'README.md': readmeWithout(README_LINES.installationHeading) });
		expect(joined).toMatch(/README/);
		expect(joined).toMatch(/installation/i);
	});

	it('accepts a README carrying every required pattern', () => {
		expect(checkReleasePolicy({ root: fixture() })).toEqual({ ok: true, problems: [] });
	});

	it('exports the required README patterns as data with RegExp matchers', () => {
		expect(Array.isArray(policy.README_REQUIRED_PATTERNS)).toBe(true);
		for (const entry of policy.README_REQUIRED_PATTERNS) {
			expect(entry.pattern).toBeInstanceOf(RegExp);
			expect(typeof entry.id).toBe('string');
			expect(typeof entry.description).toBe('string');
		}
	});
});

describe('release policy: build artifacts', () => {
	it('reports exactly one named build-first problem when main.js is missing', () => {
		const problems = problemsFor({ 'main.js': undefined });
		expect(problems).toHaveLength(1);
		expect(problems[0]).toMatch(/run a production build first/);
	});

	it('reports a missing styles.css', () => {
		expect(joinedProblems({ 'styles.css': undefined })).toMatch(/styles\.css/);
	});

	it('skips every artifact rule when requireArtifacts is false', () => {
		expect(
			checkReleasePolicy({
				root: fixture({ 'main.js': undefined, 'styles.css': undefined }),
				requireArtifacts: false,
			}),
		).toEqual({ ok: true, problems: [] });
	});

	it('exports the banned main.js markers as data', () => {
		expect(policy.BANNED_MAIN_MARKERS).toEqual(EXPECTED_BANNED_MARKERS);
	});

	for (const marker of EXPECTED_BANNED_MARKERS) {
		it(`rejects main.js containing the banned marker "${marker}"`, () => {
			expect(joinedProblems({ 'main.js': `const marker = "${marker}";` })).toMatch(/main\.js/);
		});
	}

	it('matches banned markers case-insensitively', () => {
		expect(joinedProblems({ 'main.js': 'const marker = "TELEMETRY";' })).toMatch(/main\.js/);
	});

	const mainJs = join(process.cwd(), 'main.js');
	it.skipIf(!existsSync(mainJs))('the built main.js carries no banned marker', () => {
		const text = readFileSync(mainJs, 'utf8').toLowerCase();
		for (const marker of EXPECTED_BANNED_MARKERS) {
			expect(text).not.toContain(marker.toLowerCase());
		}
	});
});
