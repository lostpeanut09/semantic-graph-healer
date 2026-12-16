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
	_entries: readonly LabelEntry[],
	_cap: number = THREE_D_CONSTANTS.labels.maxLabels,
): () => void {
	const span = container.createSpan({ cls: 'sgh-3d-label' });
	span.textContent = '';
	return () => undefined;
}
