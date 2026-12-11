import { describe, expect, it } from 'vitest';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawSizeGate from '../../scripts/check-bundle-size.mjs';

type SizeGate = {
	BUNDLE_BUDGET_BYTES: number;
	checkBundleSize: (bytes: number, budget?: number) => { ok: boolean; message: string };
	topContributors: (metafile: unknown, limit?: number) => Array<{ file: string; bytes: number }>;
};

const sizeGate = rawSizeGate as unknown as SizeGate;
const { BUNDLE_BUDGET_BYTES, checkBundleSize, topContributors } = sizeGate;

describe('check-bundle-size', () => {
	it('pins the 200 KB budget (INF-14 / D-10)', () => {
		expect(BUNDLE_BUDGET_BYTES).toBe(204800);
	});

	it('boundary: 204800 is ok, 204801 fails (the gate can fail)', () => {
		expect(checkBundleSize(204799).ok).toBe(true);
		expect(checkBundleSize(204800).ok).toBe(true);
		expect(checkBundleSize(204801).ok).toBe(false);
	});

	it('names actual and budget bytes in the failure message', () => {
		const { ok, message } = checkBundleSize(204801);
		expect(ok).toBe(false);
		expect(message).toContain('204801');
		expect(message).toContain('204800');
	});

	it('accepts an explicit budget override', () => {
		expect(checkBundleSize(10, 10).ok).toBe(true);
		expect(checkBundleSize(11, 10).ok).toBe(false);
	});

	it('topContributors sorts descending and honors the limit', () => {
		const metafile = {
			outputs: {
				'main.js': {
					inputs: {
						'small.js': { bytesInOutput: 10 },
						'big.js': { bytesInOutput: 300 },
						'mid.js': { bytesInOutput: 100 },
					},
				},
			},
		};
		expect(topContributors(metafile)).toEqual([
			{ file: 'big.js', bytes: 300 },
			{ file: 'mid.js', bytes: 100 },
			{ file: 'small.js', bytes: 10 },
		]);
		const topTwo = topContributors(metafile, 2);
		expect(topTwo).toHaveLength(2);
		expect(topTwo[0]).toEqual({ file: 'big.js', bytes: 300 });
	});
});
