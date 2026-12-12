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
		setupFiles: ['obsidian-test-mocks/vitest-setup', 'tests/setup/indexeddb.ts'],
		include: ['tests/**/*.test.ts', 'tests/**/*.spec.ts'],
		coverage: {
			provider: 'v8',
			reporter: ['text', 'lcov'],
			exclude: ['**/*.test.ts', '**/*.spec.ts', '**/obsidian.ts'],
			// Measured on 2026-12-11 (full suite, win32, Node 26.5.1):
			// statements 85.15, branches 75.83, functions 92.03, lines 87.63.
			// Each threshold is the measured percentage rounded DOWN, so any
			// coverage regression turns the suite red instead of being reported.
			thresholds: {
				statements: 85,
				branches: 75,
				functions: 92,
				lines: 87,
			},
		},
	},
});
