/**
 * The cross-view interaction contract: one leaf-reuse helper shared by every
 * view-opening command, the optional "show in 3D" row action threaded through
 * the dashboard's deps, and the bounded open-3D command. No GPU, no Obsidian
 * runtime: leaves and workspaces are structural fakes.
 */
import { describe, expect, it } from 'vitest';
import { openViewLeaf, type LeafWorkspace, type ViewLeaf } from '../../../src/ui/openViewLeaf';

/** One leaf whose setViewState records into the shared call log. */
function makeLeaf(
	name: string,
	calls: string[],
	states: { type: string; active: boolean }[],
): ViewLeaf {
	return {
		setViewState: async (state) => {
			calls.push(`setViewState:${name}`);
			states.push(state);
		},
	};
}

interface FakeOptions {
	existing?: readonly unknown[];
	rightLeaf?: ViewLeaf | null;
	newLeaf?: ViewLeaf;
}

/** A workspace subset that records every call in order. */
function fakeWorkspace(options: FakeOptions = {}) {
	const calls: string[] = [];
	const revealed: unknown[] = [];
	const states: { type: string; active: boolean }[] = [];
	const rightLeaf =
		options.rightLeaf === undefined ? makeLeaf('right', calls, states) : options.rightLeaf;
	const newLeaf = options.newLeaf ?? makeLeaf('new', calls, states);
	const existing = options.existing ?? [];
	const workspace: LeafWorkspace = {
		getLeavesOfType: (type) => {
			calls.push(`getLeavesOfType:${type}`);
			return existing as { length: number } & ArrayLike<unknown>;
		},
		revealLeaf: async (leaf) => {
			calls.push('revealLeaf');
			revealed.push(leaf);
		},
		getRightLeaf: (split) => {
			calls.push(`getRightLeaf:${String(split)}`);
			return rightLeaf;
		},
		getLeaf: (split) => {
			calls.push(`getLeaf:${String(split)}`);
			return newLeaf;
		},
	};
	return { workspace, calls, revealed, states };
}

describe('openViewLeaf', () => {
	it('reveals an existing leaf of the type once and creates nothing', async () => {
		const existingLeaf = { id: 'existing' };
		const { workspace, calls, revealed } = fakeWorkspace({ existing: [existingLeaf] });

		await openViewLeaf(workspace, 'sgh-dashboard');

		expect(calls.join(' ')).toBe('getLeavesOfType:sgh-dashboard revealLeaf');
		expect(revealed).toEqual([existingLeaf]);
	});

	it('prefers the right leaf, activates the view and then reveals it', async () => {
		const { workspace, calls, revealed, states } = fakeWorkspace();

		await openViewLeaf(workspace, 'sgh-dashboard');

		expect(calls).toEqual([
			'getLeavesOfType:sgh-dashboard',
			'getRightLeaf:false',
			'setViewState:right',
			'revealLeaf',
		]);
		expect(states).toEqual([{ type: 'sgh-dashboard', active: true }]);
		expect(revealed).toHaveLength(1);
	});

	it('falls back to a new tab leaf when no right leaf exists', async () => {
		const { workspace, calls, states } = fakeWorkspace({ rightLeaf: null });

		await openViewLeaf(workspace, 'sgh-3d-view');

		expect(calls).toEqual([
			'getLeavesOfType:sgh-3d-view',
			'getRightLeaf:false',
			'getLeaf:true',
			'setViewState:new',
			'revealLeaf',
		]);
		expect(states).toEqual([{ type: 'sgh-3d-view', active: true }]);
	});

	it('propagates a rejecting reveal to the caller', async () => {
		const base = fakeWorkspace();
		const workspace: LeafWorkspace = {
			...base.workspace,
			revealLeaf: async () => {
				throw new Error('reveal boom');
			},
		};

		await expect(openViewLeaf(workspace, 'sgh-dashboard')).rejects.toThrow('reveal boom');
	});
});
