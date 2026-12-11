import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import rawConfig from '../vitest.config';

const METRICS = ['lines', 'functions', 'branches', 'statements'] as const;
type Thresholds = Partial<Record<(typeof METRICS)[number], number>>;

// The config default export is a plain object here; narrow it for type-aware linting.
interface CoverageShape {
	test?: { coverage?: { thresholds?: Thresholds } };
}
const config = rawConfig as unknown as CoverageShape;

describe('coverage configuration (vitest.config.ts)', () => {
	const thresholds = config.test?.coverage?.thresholds;

	it('sets a positive integer threshold for lines, functions, branches and statements', () => {
		expect(thresholds).toBeDefined();
		for (const metric of METRICS) {
			const value = thresholds?.[metric] ?? 0;
			expect(typeof thresholds?.[metric], `${metric} threshold must be a number`).toBe('number');
			expect(Number.isInteger(value), `${metric} threshold must be an integer`).toBe(true);
			expect(value, `${metric} threshold must be positive`).toBeGreaterThan(0);
		}
	});

	it('is enforced by CI: the quality workflow runs vitest with --coverage', () => {
		const workflow = readFileSync(
			join(process.cwd(), '.github', 'workflows', 'quality.yml'),
			'utf8',
		);
		expect(workflow).toMatch(/npx vitest run[^\n]*--coverage/);
	});
});
