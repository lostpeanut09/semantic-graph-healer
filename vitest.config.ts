import { defineConfig } from 'vitest/config';

export default defineConfig({
	resolve: {
		alias: {
			obsidian: '/tests/obsidian.ts',
		},
	},
	test: {
		globals: true,
		environment: 'jsdom',
		setupFiles: ['obsidian-test-mocks/vitest-setup'],
		include: ['tests/**/*.test.ts', 'tests/**/*.spec.ts'],
		coverage: {
			provider: 'v8',
			reporter: ['text', 'lcov'],
			exclude: ['**/*.test.ts', '**/*.spec.ts', '**/obsidian.ts'],
		},
	},
});
