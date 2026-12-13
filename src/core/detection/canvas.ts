/**
 * DET-17 JSON Canvas counting: node/edge types, degree maps and black-hole
 * findings. Pure - no `obsidian`, no `zod`, no fs - so it is worker-safe; only
 * the adapter that reads `.canvas` files touches the vault.
 *
 * A canvas node is a black hole when it has outgoing edges and no incoming
 * ones (05-CONTEXT: "outgoing but no incoming"), the inverse of DET-06's sink.
 * Node `file`/`url` references are data here: they are never resolved or
 * opened (T-05-18).
 */
import { DEFAULT_CONSTANTS } from './constants';
import { compareCodeUnits, findingId } from './id';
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

/**
 * Counts out/in degrees from edges whose BOTH endpoints are known nodes.
 * An edge naming a deleted or unknown node id is only a dangling-edge count:
 * crediting it would invent a phantom black hole (05-RESEARCH Pitfall 14).
 */
export function canvasDegrees(canvas: JsonCanvas): CanvasDegrees {
	const known = new Set(canvas.nodes.map((node) => node.id));
	const out = new Map<string, number>();
	const incoming = new Map<string, number>();
	let danglingEdges = 0;
	for (const edge of canvas.edges) {
		if (!known.has(edge.fromNode) || !known.has(edge.toNode)) {
			danglingEdges += 1;
			continue;
		}
		out.set(edge.fromNode, (out.get(edge.fromNode) ?? 0) + 1);
		incoming.set(edge.toNode, (incoming.get(edge.toNode) ?? 0) + 1);
	}
	return { out, in: incoming, danglingEdges };
}

/**
 * One finding per black-hole node, ordered by (canvas path, node id) so the
 * output is independent of vault listing and edge insertion order. `parsed`
 * counts the canvases consumed: every input is already parsed JSON.
 * `confidence` defaults to the shipped constant so tuning it moves canvas
 * findings too (IN-01).
 */
export function detectCanvasBlackHoles(
	canvases: readonly CanvasFileInput[],
	confidence: number = DEFAULT_CONSTANTS.confidences['canvas-black-hole'],
): CanvasSummary {
	const findings: Finding[] = [];
	let danglingEdges = 0;
	const ordered = [...canvases].sort((a, b) => compareCodeUnits(a.path, b.path));
	for (const { path, canvas } of ordered) {
		const degrees = canvasDegrees(canvas);
		danglingEdges += degrees.danglingEdges;
		const nodeIds = canvas.nodes.map((node) => node.id).sort(compareCodeUnits);
		for (const nodeId of nodeIds) {
			const outDegree = degrees.out.get(nodeId) ?? 0;
			const inDegree = degrees.in.get(nodeId) ?? 0;
			if (outDegree === 0 || inDegree > 0) continue;
			findings.push({
				id: findingId('canvas-black-hole', `node:${nodeId}`, [path]),
				kind: 'canvas-black-hole',
				confidence,
				notes: [path],
				explanation: `Canvas node ${nodeId} has ${outDegree} outgoing and ${inDegree} incoming edges.`,
				suggestion: { kind: 'add-canvas-edge', payload: { canvas: path, node: nodeId } },
			});
		}
	}
	return { findings, danglingEdges, parsed: canvases.length };
}
