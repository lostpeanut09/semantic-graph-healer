import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Identifiers that only exist through zod re-exports the plugin does not use
 * (the locale namespace and the JSON-schema converters). esbuild.config.mjs
 * stubs the locale index and the fromJSONSchema converter, so a future caller
 * of any of them would fail at runtime - source must never reference them.
 */
const UNUSED_ZOD_INTERNALS = [/\blocales\b/, /\btoJSONSchema\b/, /\bfromJSONSchema\b/];

function findUnusedZodInternals(source: string): string[] {
	return UNUSED_ZOD_INTERNALS.filter((pattern) => pattern.test(source)).map((pattern) => pattern.source);
}

function walk(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
	);
}

describe('zod internals guard', () => {
	it('fires on a snippet that uses the stubbed re-exports', () => {
		const snippet = [
			"import { z } from 'zod';",
			'const locale = z.locales.it();',
			'const json = z.toJSONSchema(z.string());',
			'const schema = z.fromJSONSchema({ type: "string" });',
		].join('\n');
		expect(findUnusedZodInternals(snippet)).toHaveLength(UNUSED_ZOD_INTERNALS.length);
	});

	it('is silent on every source file under src/', () => {
		const files = walk('src').filter((file) => /\.(ts|tsx|js|mjs|cjs|svelte)$/.test(file));
		expect(files.length).toBeGreaterThan(0);
		const offenders = files.flatMap((file) => {
			const matches = findUnusedZodInternals(readFileSync(file, 'utf8'));
			return matches.map((match) => `${file}: ${match}`);
		});
		expect(offenders).toEqual([]);
	});

	it('keeps the esbuild stub plugin in place', () => {
		const config = readFileSync('esbuild.config.mjs', 'utf8');
		expect(config).toContain('stubUnusedZodInternals');
	});
});
