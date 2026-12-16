/**
 * The label overlay: text spans for the notes the LOD plan keeps visible.
 *
 * The security contract is the whole design: a vault-authored note name is
 * written as `textContent` only - never innerHTML, never an attribute - so a
 * hostile string is inert by construction (T-11-12). The caller supplies the
 * canonical order (highest degree first) and positions the layer through CSS;
 * this module only fills it, capped by the constants budget.
 */
import { THREE_D_CONSTANTS } from './constants';

/** One visible label: the node it belongs to and the text to render. */
export interface LabelEntry {
	readonly path: string;
	readonly label: string;
}

/** Renders at most `cap` labels; re-rendering replaces the previous set. Returns an emptying detach. */
export function renderLabels(
	container: HTMLElement,
	entries: readonly LabelEntry[],
	cap: number = THREE_D_CONSTANTS.labels.maxLabels,
): () => void {
	// Re-rendering is the update path: a node that left the visible set loses
	// its span because the previous set is cleared first.
	container.empty();
	const limit = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : 0;
	const spans: HTMLElement[] = [];
	for (const entry of entries.slice(0, limit)) {
		const span = container.createSpan({ cls: 'sgh-3d-label' });
		// The only write: a text node. A vault string never becomes markup (T-11-12).
		span.textContent = entry.label;
		spans.push(span);
	}
	return () => {
		for (const span of spans) span.remove();
		spans.length = 0;
	};
}
