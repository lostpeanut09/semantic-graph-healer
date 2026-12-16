import { describe, expect, it } from 'vitest';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawSizeGate from '../../scripts/check-bundle-size.mjs';

type SizeGate = {
	BUNDLE_BUDGET_BYTES: number;
	BUNDLE_WARN_BYTES: number;
	BUNDLE_FAIL_BYTES: number;
	checkBundleSize: (
		bytes: number,
		budget?: number,
	) => { ok: boolean; level: string; message: string };
	topContributors: (metafile: unknown, limit?: number) => Array<{ file: string; bytes: number }>;
};

const sizeGate = rawSizeGate as unknown as SizeGate;
const { BUNDLE_BUDGET_BYTES, BUNDLE_WARN_BYTES, BUNDLE_FAIL_BYTES, checkBundleSize, topContributors } =
	sizeGate;

describe('check-bundle-size', () => {
	it('pins the soft budget (INF-14 / D-10, spec of 2026-12-16)', () => {
		expect(BUNDLE_WARN_BYTES).toBe(1572864);
		expect(BUNDLE_FAIL_BYTES).toBe(5000000);
		expect(BUNDLE_BUDGET_BYTES).toBe(5000000);
	});

	it('boundary: at the warn line is ok, above it warns but passes', () => {
		expect(checkBundleSize(1572864)).toMatchObject({ ok: true, level: 'ok' });
		expect(checkBundleSize(1572865)).toMatchObject({ ok: true, level: 'warn' });
		expect(checkBundleSize(4999999)).toMatchObject({ ok: true, level: 'warn' });
	});

	it('boundary: at the fail ceiling the gate fails', () => {
		expect(checkBundleSize(5000000)).toMatchObject({ ok: false, level: 'fail' });
		expect(checkBundleSize(5000001).ok).toBe(false);
	});

	it('names actual and ceiling bytes in the failure message', () => {
		const { ok, message } = checkBundleSize(5000001);
		expect(ok).toBe(false);
		expect(message).toContain('5000001');
		expect(message).toContain('5000000');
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
