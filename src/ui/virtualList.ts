/**
 * Fixed-height windowing math for the findings list (no DOM, no measurement).
 *
 * The row height is a declared constant that doubles as the minimum pointer
 * target, so rows clamp to one line instead of being measured during render.
 * Output stays bounded no matter how many findings a report carries: the
 * spacer always reports the full `rowCount x ROW_HEIGHT` height while only
 * the visible window plus overscan is ever handed to the DOM.
 */

/** One row's height in px; also the minimum interactive target size. */
export const ROW_HEIGHT = 44;

/** Extra rows rendered beyond each viewport edge so fast scrolls stay filled. */
export const OVERSCAN = 8;

/** Geometry inputs for one window computation. */
export interface WindowInput {
	readonly scrollTop: number;
	readonly viewportHeight: number;
	readonly rowCount: number;
}

/** The computed window: slice bounds plus the spacer/offset geometry. */
export interface ListWindow {
	readonly startIndex: number;
	readonly endIndex: number;
	readonly spacerHeight: number;
	readonly offsetY: number;
}

function finiteNonNegative(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Computes the render window for a scroll position. All inputs are clamped:
 * non-finite or negative values read as zero, an empty list or a zero-height
 * viewport yields an empty zero-height window, and a scroll position beyond
 * the maximum clamps the first row to the last row so the end index never
 * overshoots the row count.
 */
export function computeWindow(input: WindowInput): ListWindow {
	const rowCount = Math.floor(finiteNonNegative(input.rowCount));
	const viewportHeight = finiteNonNegative(input.viewportHeight);
	const spacerHeight = rowCount * ROW_HEIGHT;
	if (rowCount === 0 || viewportHeight === 0) {
		return { startIndex: 0, endIndex: 0, spacerHeight: 0, offsetY: 0 };
	}
	const scrollTop = finiteNonNegative(input.scrollTop);
	const visibleRows = Math.ceil(viewportHeight / ROW_HEIGHT);
	const firstRow = Math.min(Math.floor(scrollTop / ROW_HEIGHT), rowCount - 1);
	const startIndex = Math.max(0, firstRow - OVERSCAN);
	const endIndex = Math.min(rowCount, startIndex + visibleRows + 2 * OVERSCAN);
	return {
		startIndex,
		endIndex,
		spacerHeight,
		offsetY: startIndex * ROW_HEIGHT,
	};
}

/** Applies a computed window to the derived findings array. */
export function sliceWindow<T>(items: readonly T[], window: ListWindow): T[] {
	return items.slice(window.startIndex, window.endIndex);
}
