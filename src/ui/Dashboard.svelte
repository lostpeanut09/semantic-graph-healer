<script lang="ts">
	import type { FileOutcome } from '../core/repair/repairPlan';
	import type { Finding } from '../core/detection/types';
	import type { DashboardStore } from './dashboardStore.svelte';
	import { DETECTOR_FILTER_OPTIONS, type DashboardFilters } from './filters';
	import FindingRow from './FindingRow.svelte';

	interface Props {
		store: DashboardStore;
		onRepair: (finding: Finding) => void;
		onApplyAll: (selectedIds: readonly string[]) => void;
		onIgnore: (finding: Finding) => void;
	}

	let { store, onRepair, onApplyAll, onIgnore }: Props = $props();

	// Health axes render as percent text, never color-only.
	function percent(value: number): string {
		return `${Math.round(value * 100)}%`;
	}

	// Per-item batch state counts projected from the last repair report's
	// per-file outcomes: written files applied, the rest failed, none pending
	// once a final report exists.
	function batchCounts(files: readonly { outcome: FileOutcome }[]): string {
		let applied = 0;
		let failed = 0;
		for (const file of files) {
			if (file.outcome === 'written') applied += 1;
			else failed += 1;
		}
		return `${applied} applied, 0 skipped, ${failed} failed, 0 pending`;
	}
</script>

<div class="sgh-dashboard">
	{#if store.health}
		<div class="sgh-dashboard-health">
			<span>Connectivity {percent(store.health.connectivity)}</span>
			<span>Link integrity {percent(store.health.linkIntegrity)}</span>
			<span>Structure {percent(store.health.structure)}</span>
			<span>Freshness {percent(store.health.freshness)}</span>
		</div>
	{/if}
	<div class="sgh-dashboard-controls">
		<select
			class="sgh-dashboard-kind-filter"
			aria-label="Filter by finding kind"
			value={store.filters.kind}
			onchange={(event) =>
				store.setFilters({ kind: event.currentTarget.value as DashboardFilters['kind'] })}
		>
			<option value="all">All kinds</option>
			{#each DETECTOR_FILTER_OPTIONS as kind (kind)}
				<option value={kind}>{kind}</option>
			{/each}
		</select>
		<input
			type="number"
			class="sgh-dashboard-confidence-filter"
			aria-label="Minimum confidence"
			min="0"
			max="1"
			step="0.05"
			value={store.filters.minConfidence}
			oninput={(event) => store.setFilters({ minConfidence: Number(event.currentTarget.value) || 0 })}
		/>
		<input
			type="text"
			class="sgh-dashboard-query-filter"
			aria-label="Filter findings by text"
			placeholder="Filter findings"
			value={store.filters.query}
			oninput={(event) => store.setFilters({ query: event.currentTarget.value })}
		/>
		<button type="button" class="sgh-dashboard-reset" onclick={() => store.resetFilters()}>Reset</button>
		<button
			type="button"
			class="sgh-dashboard-apply-all"
			onclick={() => onApplyAll([...store.selectedIds])}
		>
			Apply All
		</button>
	</div>
	{#if store.lastRepairReport}
		<div class="sgh-dashboard-batch-state">
			Last batch {store.lastRepairReport.state}: {batchCounts(store.lastRepairReport.files)}
		</div>
	{:else if store.batchProgress}
		<div class="sgh-dashboard-batch-state">
			Batch {store.batchProgress.phase}{store.batchProgress.state ? ` (${store.batchProgress.state})` : ''}
		</div>
	{/if}
	<div class="sgh-dashboard-findings">
		{#each store.filteredFindings as finding (finding.id)}
			<FindingRow
				{finding}
				selected={store.selectedIds.has(finding.id)}
				{onRepair}
				{onIgnore}
				onToggleSelect={(id) => store.toggleSelection(id)}
			/>
		{/each}
	</div>
</div>
