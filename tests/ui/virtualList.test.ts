import { describe, expect, it } from 'vitest';
import { OVERSCAN, ROW_HEIGHT, computeWindow, sliceWindow } from '../../src/ui/virtualList';

/**
 * Pure windowing math: exact spacer/slice bounds at the top, middle, beyond
 * the maximum, and zero cases. No DOM, no measurement, no timing assertions.
 */
describe('virtual list windowing math', () => {
	it('pins the row height contract at exactly 44 (the minimum target unit)', () => {
		expect(ROW_HEIGHT).toBe(44);
		expect(OVERSCAN).toBe(8);
	});

	it('at the top of a 5,000-row list renders a bounded window with the full spacer height', () => {
		const win = computeWindow({ scrollTop: 0, viewportHeight: 440, rowCount: 5000 });
		expect(win.startIndex).toBe(0);
		// 10 visible rows (440 / 44) + 2 x OVERSCAN = 26, at most 50 by contract.
		expect(win.endIndex).toBeLessThanOrEqual(10 + 2 * OVERSCAN);
		expect(win.endIndex - win.startIndex).toBeLessThanOrEqual(50);
		expect(win.spacerHeight).toBe(5000 * ROW_HEIGHT);
		expect(win.offsetY).toBe(0);
	});

	it('scrolling to row 100 starts the window exactly OVERSCAN rows earlier', () => {
		const items = Array.from({ length: 5000 }, (_, i) => `finding-${i}`);
		const win = computeWindow({
			scrollTop: 100 * ROW_HEIGHT,
			viewportHeight: 440,
			rowCount: items.length,
		});
		expect(win.startIndex).toBe(100 - OVERSCAN);
		expect(sliceWindow(items, win)[0]).toBe('finding-92');
		expect(win.offsetY).toBe((100 - OVERSCAN) * ROW_HEIGHT);
		expect(win.spacerHeight).toBe(5000 * ROW_HEIGHT);
	});

	it('clamps a scroll position beyond the maximum without overshoot or negative indices', () => {
		const win = computeWindow({
			scrollTop: 999999 * ROW_HEIGHT,
			viewportHeight: 440,
			rowCount: 5000,
		});
		expect(win.endIndex).toBe(5000);
		expect(win.startIndex).toBeGreaterThanOrEqual(0);
		expect(win.startIndex).toBeLessThanOrEqual(win.endIndex);
		expect(win.offsetY).toBe(win.startIndex * ROW_HEIGHT);
		expect(win.spacerHeight).toBe(5000 * ROW_HEIGHT);
	});

	it('clamps a negative scroll position to the top', () => {
		const win = computeWindow({ scrollTop: -440, viewportHeight: 440, rowCount: 5000 });
		expect(win.startIndex).toBe(0);
		expect(win.offsetY).toBe(0);
	});

	it('returns an empty zero-height window for zero rows and zero viewport, with no NaN anywhere', () => {
		const noRows = computeWindow({ scrollTop: 0, viewportHeight: 440, rowCount: 0 });
		expect(noRows).toEqual({ startIndex: 0, endIndex: 0, spacerHeight: 0, offsetY: 0 });

		const noViewport = computeWindow({ scrollTop: 0, viewportHeight: 0, rowCount: 5000 });
		expect(noViewport).toEqual({ startIndex: 0, endIndex: 0, spacerHeight: 0, offsetY: 0 });

		for (const win of [noRows, noViewport]) {
			expect(Number.isFinite(win.startIndex)).toBe(true);
			expect(Number.isFinite(win.endIndex)).toBe(true);
			expect(Number.isFinite(win.spacerHeight)).toBe(true);
			expect(Number.isFinite(win.offsetY)).toBe(true);
		}
		expect(sliceWindow([], noRows)).toEqual([]);
	});
});
