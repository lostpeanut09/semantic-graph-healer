// Release-policy checklist mirroring the community directory's automated review.
// The directory scans Manifest / Releases / Source code / Build verification on
// every release, so this module makes that shape local and machine-checkable.
// Policy mismatches are returned as problems; only unreadable or unparsable
// JSON raises the named error.
// Usage: node scripts/check-release-policy.mjs
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkVersionSync } from './check-version-sync.mjs';

const STRICT_SEMVER = /^\d+\.\d+\.\d+$/;
const MAX_DESCRIPTION = 250;

// The disclosures the directory expects in README.md. Exported as data so
// later documentation work extends the list without touching rule logic.
export const README_REQUIRED_PATTERNS = [
	{
		id: 'ai-network-disclosure',
		description: 'AI and network use disclosure',
		pattern: /AI and network use/i,
	},
	{
		id: 'no-telemetry',
		description: 'no-telemetry statement',
		pattern: /no telemetry/i,
	},
	{
		id: 'gpl-license',
		description: 'GPL license reference',
		pattern: /GPL-3\.0|GNU General Public License/,
	},
	{
		id: 'test-vault',
		description: 'test-vault development statement',
		pattern: /test-vault|test vault/i,
	},
	{
		id: 'privacy-statement',
		description: 'privacy statement section',
		pattern: /## Privacy/,
	},
	{
		id: 'telemetry-none',
		description: 'formal telemetry-none disclosure',
		pattern: /Telemetry: none/i,
	},
	{
		id: 'installation',
		description: 'installation section',
		pattern: /## Installation/,
	},
];

// Mirrors checks/phase2-checks.ps1 (Test-BannedSubstrings): the built bundle
// must never carry telemetry, obfuscation or self-update markers.
export const BANNED_MAIN_MARKERS = [
	'telemetry',
	'obfuscate',
	'self-update',
	'updateURL',
	'updateEndpoint',
];

export class ReleasePolicyError extends Error {
	constructor(file, reason) {
		super(`${file}: ${reason}`);
		this.name = 'ReleasePolicyError';
		this.file = file;
	}
}

function readJson(root, file) {
	const path = join(root, file);
	if (!existsSync(path)) throw new ReleasePolicyError(file, 'file is missing');
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(path, 'utf8'));
	} catch (error) {
		throw new ReleasePolicyError(file, `unparsable JSON (${error.message})`);
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new ReleasePolicyError(file, 'expected a JSON object');
	}
	return parsed;
}

function readText(root, file) {
	const path = join(root, file);
	if (!existsSync(path)) return undefined;
	return readFileSync(path, 'utf8');
}

function isHttpUrl(value) {
	if (typeof value !== 'string') return false;
	try {
		const url = new URL(value);
		return url.protocol === 'https:' || url.protocol === 'http:';
	} catch {
		return false;
	}
}

function checkManifest(manifest, problems) {
	const id = manifest.id;
	if (typeof id !== 'string' || id.length === 0) {
		problems.push('manifest.json: id is missing');
	} else {
		if (/obsidian/i.test(id)) problems.push(`manifest.json: id "${id}" must not contain "obsidian"`);
		if (/plugin$/i.test(id)) problems.push(`manifest.json: id "${id}" must not end with "plugin"`);
		if (!/^[a-z-]+$/.test(id))
			problems.push(
				`manifest.json: id "${id}" must contain only lowercase letters and hyphens`,
			);
	}
	const name = manifest.name;
	if (typeof name !== 'string' || name.length === 0) {
		problems.push('manifest.json: name is missing');
	} else {
		if (/obsidian/i.test(name))
			problems.push(`manifest.json: name "${name}" must not contain "Obsidian"`);
		if (/\bplugin\b/i.test(name))
			problems.push(`manifest.json: name "${name}" must not contain the word "Plugin"`);
	}
	const description = manifest.description;
	if (typeof description !== 'string' || description.length === 0) {
		problems.push('manifest.json: description is missing');
	} else {
		if (!description.endsWith('.'))
			problems.push('manifest.json: description must end with a period');
		if (/obsidian/i.test(description))
			problems.push('manifest.json: description must not contain "Obsidian"');
		if (description.length > MAX_DESCRIPTION)
			problems.push(
				`manifest.json: description is ${description.length} characters; the maximum is ${MAX_DESCRIPTION}`,
			);
	}
	const { version } = manifest;
	if (typeof version !== 'string' || !STRICT_SEMVER.test(version)) {
		problems.push(`manifest.json: version ${version} is not strict semver x.y.z`);
	}
	if (manifest.isDesktopOnly !== true) {
		problems.push('manifest.json: isDesktopOnly must be true');
	}
	for (const field of ['updateURL', 'updateEndpoint']) {
		if (Object.prototype.hasOwnProperty.call(manifest, field)) {
			problems.push(`manifest.json: updateURL/updateEndpoint is forbidden (found ${field})`);
		}
	}
	if (Object.prototype.hasOwnProperty.call(manifest, 'fundingUrl')) {
		const fundingUrl = manifest.fundingUrl;
		let valid;
		if (typeof fundingUrl === 'string') {
			valid = isHttpUrl(fundingUrl);
		} else if (fundingUrl !== null && typeof fundingUrl === 'object' && !Array.isArray(fundingUrl)) {
			// The Manifest reference allows a map of link label -> URL.
			const values = Object.values(fundingUrl);
			valid = values.length > 0 && values.every(isHttpUrl);
		} else {
			valid = false;
		}
		if (!valid) {
			problems.push(
				`manifest.json: fundingUrl ${JSON.stringify(fundingUrl)} is not a valid http(s) URL or map of http(s) URLs`,
			);
		}
	}
}

function checkLicense(root, problems) {
	const license = readText(root, 'LICENSE');
	if (license === undefined) {
		problems.push('LICENSE: file is missing');
		return;
	}
	if (!/GNU General Public License|GPL-3\.0/i.test(license)) {
		problems.push('LICENSE: does not reference GPL-3.0');
	}
}

function checkReadme(root, problems) {
	const readme = readText(root, 'README.md');
	if (readme === undefined) {
		problems.push('README.md: file is missing');
		return;
	}
	for (const rule of README_REQUIRED_PATTERNS) {
		if (!rule.pattern.test(readme)) {
			problems.push(`README.md: missing ${rule.description}`);
		}
	}
}

function checkArtifacts(root, problems) {
	const mainJsPath = join(root, 'main.js');
	if (!existsSync(mainJsPath)) {
		problems.push(
			'main.js: missing - run a production build first (node esbuild.config.mjs production)',
		);
	} else {
		const bundle = readFileSync(mainJsPath, 'utf8').toLowerCase();
		for (const marker of BANNED_MAIN_MARKERS) {
			if (bundle.includes(marker.toLowerCase())) {
				problems.push(`main.js: contains banned marker "${marker}"`);
			}
		}
	}
	if (!existsSync(join(root, 'styles.css'))) {
		problems.push('styles.css: file is missing');
	}
}

export function checkReleasePolicy({ root = process.cwd(), requireArtifacts = true } = {}) {
	const problems = [];
	const manifest = readJson(root, 'manifest.json');
	checkManifest(manifest, problems);
	// versions.json is a published contract; the sync gate already owns its
	// invariants, so delegate instead of duplicating the logic. Each problem
	// already names its file (versions.json, manifest.json or README.md).
	const sync = checkVersionSync({ root });
	for (const problem of sync.problems) problems.push(problem);
	checkLicense(root, problems);
	checkReadme(root, problems);
	if (requireArtifacts) checkArtifacts(root, problems);
	return { ok: problems.length === 0, problems };
}

const isCli =
	typeof process.argv[1] === 'string' &&
	import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCli) {
	let result;
	try {
		result = checkReleasePolicy();
	} catch (error) {
		if (error instanceof ReleasePolicyError) {
			console.error(error.message);
			process.exit(1);
		}
		throw error;
	}
	if (!result.ok) {
		for (const problem of result.problems) console.error(problem);
		process.exit(1);
	}
	console.log('release policy: ok');
}
