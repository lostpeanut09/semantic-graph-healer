/**
 * DET-17 JSON Canvas counting: node/edge types, degree maps and black-hole
 * findings. Pure - no `obsidian`, no `zod`, no fs - so it is worker-safe; only
 * the adapter that reads `.canvas` files touches the vault.
 *
 * RED stubs: the tests are written first, so these bodies deliberately return
 * empty results and the behavior tests fail on their planned assertions
 * instead of on a missing module.
 */
import type { Finding } from './types';

/** One JSON Canvas node: only the fields counting needs (references are never opened). */
export interface JsonCanvasNode {
	readonly id: string;
	readonly type: string;
	readonly file?: string;
	readonly url?: string;
	readonly label?: string;
}

/** One JSON Canvas edge: the two endpoints degrees are counted from. */
export interface JsonCanvasEdge {
	readonly id: string;
	readonly fromNode: string;
	readonly toNode: string;
}

/** A parsed JSON Canvas document; both arrays are optional in the spec. */
export interface JsonCanvas {
	readonly nodes: readonly JsonCanvasNode[];
	readonly edges: readonly JsonCanvasEdge[];
}

/** The spec's absent arrays, as the value a failed parse falls back to. */
export const EMPTY_CANVAS_FILE: JsonCanvas = { nodes: [], edges: [] };

/** One parsed canvas together with the vault path it came from. */
export interface CanvasFileInput {
	readonly path: string;
	readonly canvas: JsonCanvas;
}

/** Out/in degree maps plus how many edges named a node the canvas does not have. */
export interface CanvasDegrees {
	readonly out: ReadonlyMap<string, number>;
	readonly in: ReadonlyMap<string, number>;
	readonly danglingEdges: number;
}

/** What the counter contributes: findings, dangling edges and how many canvases it consumed. */
export interface CanvasSummary {
	readonly findings: Finding[];
	readonly danglingEdges: number;
	readonly parsed: number;
}

/** RED stub: returns no degrees. */
export function canvasDegrees(_canvas: JsonCanvas): CanvasDegrees {
	return { out: new Map(), in: new Map(), danglingEdges: 0 };
}

/** RED stub: returns no findings. */
export function detectCanvasBlackHoles(_canvases: readonly CanvasFileInput[]): CanvasSummary {
	return { findings: [], danglingEdges: 0, parsed: 0 };
}
