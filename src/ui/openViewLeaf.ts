/**
 * One leaf-reuse contract shared by every view-opening entry point: reveal the
 * existing leaf of a view type, or create one (right split preferred, then a
 * new tab), activate the view and reveal it.
 *
 * The workspace is a structural subset - only the four calls this contract
 * needs - so tests fake it without an Obsidian runtime and the helper imports
 * no obsidian value (types only).
 */

/** The leaf surface used here: activating a view type is the only mutation. */
export interface ViewLeaf {
	setViewState(state: { type: string; active: boolean }): Promise<void>;
}

/** The workspace subset: leaf lookup, leaf creation and reveal. */
export interface LeafWorkspace {
	getLeavesOfType(type: string): { length: number } & ArrayLike<unknown>;
	revealLeaf(leaf: unknown): Promise<void>;
	getRightLeaf(split: boolean): ViewLeaf | null;
	getLeaf(split: boolean | 'tab' | 'split' | 'window'): ViewLeaf;
}

/** Opens (or reveals) the single leaf of `viewType`. */
export async function openViewLeaf(workspace: LeafWorkspace, viewType: string): Promise<void> {
	const existing = workspace.getLeavesOfType(viewType)[0];
	if (existing !== undefined) {
		await workspace.revealLeaf(existing);
		return;
	}
	const leaf = workspace.getRightLeaf(false) ?? workspace.getLeaf(true);
	await leaf.setViewState({ type: viewType, active: true });
	await workspace.revealLeaf(leaf);
}
