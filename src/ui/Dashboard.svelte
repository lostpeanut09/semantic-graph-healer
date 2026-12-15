<script lang="ts">
	import type { Finding } from '../core/detection/types';
	import type { DashboardStore } from './dashboardStore.svelte';
	import FindingRow from './FindingRow.svelte';

	interface Props {
		store: DashboardStore;
		onRepair: (finding: Finding) => void;
	}

	let { store, onRepair }: Props = $props();

	// Health axes render as percent text, never color-only.
	function percent(value: number): string {
		return `${Math.round(value * 100)}%`;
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
	<div class="sgh-dashboard-findings">
		{#each store.findings as finding (finding.id)}
			<FindingRow {finding} {onRepair} />
		{/each}
	</div>
</div>
