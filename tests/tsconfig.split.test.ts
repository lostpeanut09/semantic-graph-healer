import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * tsconfig.split.test.ts — proves the TypeScript project split is real:
 * the plugin source compiles without Node types while tests and configs keep
 * them via tsconfig.test.json. The firing control pair (red under the base
 * types, green with node types) shows the separation is enforced, not just
 * documented. See 02-REVIEW.md WR-11 and 02-VERIFICATION.md T5.
 */

const root = process.cwd();
const toPosix = (p: string) => p.replaceAll('\\', '/');

interface TsConfigShape {
	extends?: string;
	compilerOptions?: { types?: string[] };
	include?: string[];
}

const readTsConfig = (name: string): TsConfigShape =>
	JSON.parse(readFileSync(join(root, name), 'utf8')) as TsConfigShape;

describe('TypeScript project split (src vs tests)', () => {
	const base = readTsConfig('tsconfig.json');
	const test = readTsConfig('tsconfig.test.json');

	it('keeps the plugin-source project free of Node types', () => {
		expect(base.compilerOptions?.types).toEqual([]);
	});

	it('includes only src and ambient types in the base project', () => {
		const include = base.include ?? [];
		expect(include).toContain('src/**/*.ts');
		expect(include).toContain('types/**/*.d.ts');
		expect(include.some((glob) => glob.startsWith('tests'))).toBe(false);
	});

	it('extends the base for the test project with Node and vitest globals', () => {
		expect(test.extends).toBe('./tsconfig.json');
		expect(test.compilerOptions?.types).toEqual(
			expect.arrayContaining(['node', 'vitest/globals']),
		);
		expect(test.include).toContain('tests/**/*.ts');
		expect(test.include).toContain('*.config.ts');
	});

	it('wires ESLint type-aware linting to both projects', () => {
		const eslintConfig = readFileSync(join(root, 'eslint.config.mts'), 'utf8');
		expect(eslintConfig).toContain('tsconfig.json');
		expect(eslintConfig).toContain('tsconfig.test.json');
	});

	it(
		'fires: a Node global fails under the base types and passes with node types',
		() => {
			const dir = mkdtempSync(join(tmpdir(), 'sgh-tsconfig-split-'));
			try {
				const probe = join(dir, 'probe.ts');
				writeFileSync(probe, 'export const pid: number = process.pid;\n');

				const writeProject = (name: string, types: string[]) => {
					const project = join(dir, name);
					writeFileSync(
						project,
						JSON.stringify(
							{
								extends: toPosix(join(root, 'tsconfig.json')),
								compilerOptions: {
									// Absolute so the green half resolves the real node types
									// instead of passing vacuously.
									typeRoots: [toPosix(join(root, 'node_modules', '@types'))],
									types,
								},
								include: [],
								files: [toPosix(probe)],
							},
							null,
							2,
						),
					);
					return project;
				};

				const run = (project: string) =>
					spawnSync(
						process.execPath,
						['node_modules/typescript/bin/tsc', '--noEmit', '-p', project],
						{ cwd: root, encoding: 'utf8' },
					);

				const red = run(writeProject('tsconfig.red.json', []));
				const redOutput = `${red.stdout}${red.stderr}`;
				expect(red.status, redOutput).not.toBe(0);
				expect(redOutput).toMatch(/process/);

				const green = run(writeProject('tsconfig.green.json', ['node']));
				expect(green.status, `${green.stdout}${green.stderr}`).toBe(0);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
		60_000,
	);
});
