<script lang="ts">
	import type { Finding } from '../core/detection/types';

	interface Props {
		finding: Finding;
		selected: boolean;
		onRepair: (finding: Finding) => void;
		onIgnore: (finding: Finding) => void;
		onReasoning?: (finding: Finding) => void;
		onGraph?: (finding: Finding) => void;
		onShow3d?: (finding: Finding) => void;
		onToggleSelect: (id: string) => void;
		/** Roving-tabindex state: only the focused row is a tab stop. */
		focused?: boolean;
		/** Reports focus entering this row so the list can sync its roving state. */
		onFocus?: (id: string) => void;
		/** Registers the row element for programmatic focus (refs only, no DOM queries). */
		registerRow?: (id: string, el: HTMLElement | null) => void;
	}

	let {
		finding,
		selected,
		onRepair,
		onIgnore,
		onReasoning,
		onGraph,
		onShow3d,
		onToggleSelect,
		focused = false,
		onFocus,
		registerRow,
	}: Props = $props();

	let rowEl: HTMLElement | null = $state(null);

	$effect(() => {
		const el = rowEl;
		if (el === null || registerRow === undefined) return;
		registerRow(finding.id, el);
		return () => {
			registerRow(finding.id, null);
		};
	});

	// Confidence is always text (never color-only): the number a user reads.
	function percent(value: number): string {
		return `${Math.round(value * 100)}%`;
	}
</script>

<div
	class="sgh-finding-row"
	data-finding-id={finding.id}
	role="listitem"
	tabindex={focused ? 0 : -1}
	bind:this={rowEl}
	onfocusin={() => onFocus?.(finding.id)}
>
	<input
		type="checkbox"
		class="sgh-finding-select"
		aria-label="Select finding for apply all"
		tabindex={focused ? 0 : -1}
		checked={selected}
		onchange={() => onToggleSelect(finding.id)}
	/>
	<span class="sgh-finding-kind">{finding.kind}</span>
	<span class="sgh-finding-confidence">{percent(finding.confidence)}</span>
	<span class="sgh-finding-notes" title={finding.notes.join(', ')}>{finding.notes.join(', ')}</span>
	<span class="sgh-finding-explanation" title={finding.explanation}>{finding.explanation}</span>
	<button
		type="button"
		class="sgh-finding-repair"
		aria-label="Repair finding"
		tabindex={focused ? 0 : -1}
		onclick={() => onRepair(finding)}>Repair</button
	>
	<button
		type="button"
		class="sgh-finding-ignore"
		aria-label="Ignore finding"
		tabindex={focused ? 0 : -1}
		onclick={() => onIgnore(finding)}>Ignore</button
	>
	{#if onReasoning !== undefined}
		<button
			type="button"
			class="sgh-finding-reasoning"
			aria-label="Reasoning for finding"
			tabindex={focused ? 0 : -1}
			onclick={() => onReasoning(finding)}>Reasoning</button
		>
	{/if}
	{#if onGraph !== undefined}
		<button
			type="button"
			class="sgh-finding-graph"
			aria-label="Graph detail for finding"
			tabindex={focused ? 0 : -1}
			onclick={() => onGraph(finding)}>Graph</button
		>
	{/if}
	{#if onShow3d !== undefined}
		<button
			type="button"
			class="sgh-finding-3d"
			aria-label="Show finding in 3D"
			tabindex={focused ? 0 : -1}
			onclick={() => onShow3d(finding)}>3D</button
		>
	{/if}
</div>
