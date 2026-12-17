import tseslint from 'typescript-eslint';
import obsidian from 'eslint-plugin-obsidianmd';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
	{
		ignores: [
			'main.js',
			'dist/**',
			'.planning/**',
			'.gsd/**',
			'test-vault/**',
			'node_modules/**',
			'eslint.config.mts',
			'knip.json',
			'esbuild.config.mjs',
			'types/**/*.d.ts',
			// Generated coverage report (vitest --coverage)
			'coverage/**',
			// Untyped ESM tool scripts - outside every TypeScript project
			'scripts/**',
			'version-bump.mjs',
			// Generated known-bad inputs for negative controls
			'checks/.negative-controls/**',
		],
	},
	...tseslint.configs.recommended,
	...tseslint.configs.recommendedTypeChecked,
	...obsidian.configs.recommended,
	{
		files: ['src/**/*.ts', 'tests/**/*.ts', '*.config.ts'],
		languageOptions: {
			parser: tseslint.parser,
			parserOptions: {
				project: ['tsconfig.json', 'tsconfig.test.json'],
			},
		},
	},
	{
		// Svelte rune modules (.svelte.ts): the compiler provides these globals,
		// so they are declared here instead of flagged as undefined.
		files: ['src/**/*.svelte.ts'],
		languageOptions: {
			globals: {
				$state: 'readonly',
				$derived: 'readonly',
				$effect: 'readonly',
				$props: 'readonly',
				$bindable: 'readonly',
				$inspect: 'readonly',
			},
		},
	},
	{
		// Detector output must never depend on locale: one code-unit comparator.
		files: ['src/core/detection/**/*.ts'],
		rules: {
			'no-restricted-syntax': [
				'error',
				{
					selector: "CallExpression[callee.property.name='localeCompare']",
					message:
						'localeCompare is locale-dependent; use compareCodeUnits (05-RESEARCH Pitfall 2).',
				},
			],
		},
	},
	{
		rules: {
			'depend/ban-dependencies': 'off',
		},
	},
	prettier,
);
