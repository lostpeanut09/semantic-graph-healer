import type { App } from 'obsidian';
import * as z from 'zod/mini';
import type { CanvasFileInput, JsonCanvas } from '../core/detection/canvas';
import { DEFAULT_CONSTANTS } from '../core/detection/constants';
import { compareCodeUnits } from '../core/detection/id';
import { parseJsonSafe } from '../model/schemas';
import type { CanvasReadResult, CanvasSkip, CanvasSource } from '../ports/canvasSource';

/**
 * One JSON Canvas document as the vault stores it. Both arrays are optional in
 * the spec, so they stay optional and are defaulted after the parse: a
 * structurally invalid array fails the whole document and the canvas is
 * skipped as malformed, instead of being silently emptied with its edges kept
 * (WR-06). Plain `z.object` strips unknown keys, and node `file`/`url` remain
 * inert data - they are never resolved or opened (T-05-18).
 */
export const jsonCanvasSchema = z.object({
	nodes: z.optional(
		z.array(
			z.object({
				id: z.string(),
				type: z.string(),
				file: z.optional(z.string()),
				url: z.optional(z.string()),
				label: z.optional(z.string()),
			}),
		),
	),
	edges: z.optional(
		z.array(
			z.object({
				id: z.string(),
				fromNode: z.string(),
				toNode: z.string(),
			}),
		),
	),
});

/**
 * The only Obsidian-aware canvas reader: `vault.getFiles` + `cachedRead`, one
 * file at a time, bounded by the shared byte cap, and parsed through
 * `parseJsonSafe` so malformed JSON becomes a skipped entry instead of a throw
 * (T-05-17).
 */
export class NativeCanvasSource implements CanvasSource {
	constructor(
		private readonly app: App,
		private readonly maxBytes: number = DEFAULT_CONSTANTS.maxCanvasBytes,
	) {}

	async readAll(): Promise<CanvasReadResult> {
		const files = this.app.vault
			.getFiles()
			.filter((file) => file.extension === 'canvas')
			.sort((a, b) => compareCodeUnits(a.path, b.path));
		const canvases: CanvasFileInput[] = [];
		const skipped: CanvasSkip[] = [];
		for (const file of files) {
			if (file.stat.size > this.maxBytes) {
				skipped.push({ path: file.path, reason: 'too-large' });
				continue;
			}
			let malformed = false;
			const parsed = parseJsonSafe(
				await this.app.vault.cachedRead(file),
				jsonCanvasSchema,
				// Both arrays are optional in the spec: the fallback stays empty and mutable.
				{ nodes: [], edges: [] },
				() => {
					malformed = true;
				},
			);
			if (malformed) {
				skipped.push({ path: file.path, reason: 'malformed' });
				continue;
			}
			// Both arrays are optional in the spec: absent means empty.
			const canvas: JsonCanvas = { nodes: parsed.nodes ?? [], edges: parsed.edges ?? [] };
			canvases.push({ path: file.path, canvas });
		}
		return { canvases, skipped };
	}
}
