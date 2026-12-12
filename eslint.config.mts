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
		rules: {
			'depend/ban-dependencies': 'off',
		},
	},
	prettier,
);
