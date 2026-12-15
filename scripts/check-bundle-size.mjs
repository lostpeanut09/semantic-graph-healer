// Bundle-size gate for the production main.js bundle.
// INF-14 / D-10: the budget is 375 KB (384000 bytes) minified.
// Revised 2026-12-15 (second raise) after two independent dated checks: the
// community installer delivers only main.js/manifest.json/styles.css, so neither
// a lazy sibling entry nor externalizing the worker string can shrink the
// delivered bundle; measured Svelte 5 runtime (43.8 KB) + lean dashboard probe
// put the floor at ~328 KB, and all realistic trims combined stay under it.
// Usage: node scripts/check-bundle-size.mjs [bundle] [--report]
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const BUNDLE_BUDGET_BYTES = 384000; // 375 KB, INF-14 / D-10 (revised 2026-12-15)

export function checkBundleSize(bytes, budget = BUNDLE_BUDGET_BYTES) {
	const ok = bytes <= budget;
	const message = ok
		? `bundle is ${bytes} bytes (budget ${budget})`
		: `bundle is ${bytes} bytes, over the ${budget}-byte budget by ${bytes - budget}`;
	return { ok, message };
}

export function topContributors(metafile, limit = 10) {
	const outputs = Object.values(metafile.outputs ?? {});
	if (outputs.length === 0) return [];
	const inputs = outputs[0].inputs ?? {};
	return Object.entries(inputs)
		.map(([file, meta]) => ({ file, bytes: meta.bytesInOutput ?? 0 }))
		.sort((a, b) => b.bytes - a.bytes)
		.slice(0, limit);
}

const isCli =
	typeof process.argv[1] === 'string' &&
	import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCli) {
	const args = process.argv.slice(2);
	const report = args.includes('--report');
	const bundlePath = args.find((arg) => !arg.startsWith('--')) ?? 'main.js';

	if (!existsSync(bundlePath)) {
		console.error(`bundle not found: ${bundlePath}`);
		process.exit(1);
	}

	const { ok, message } = checkBundleSize(readFileSync(bundlePath).length);
	console.log(`${bundlePath}: ${message}`);

	if (report) {
		if (!existsSync('bundle-metafile.json')) {
			console.error('bundle-metafile.json not found - run a production build first');
			process.exit(1);
		}
		const metafile = JSON.parse(readFileSync('bundle-metafile.json', 'utf8'));
		console.log('top contributors:');
		for (const { file, bytes } of topContributors(metafile)) {
			console.log(`  ${String(bytes).padStart(8)}  ${file}`);
		}
	}

	process.exit(ok ? 0 : 1);
}
