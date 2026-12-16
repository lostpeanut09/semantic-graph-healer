<script lang="ts">
	import type { Finding } from '../core/detection/types';
	import { REASONING_UNAVAILABLE, type TribunalRationale } from './graphDetail';

	interface Props {
		finding: Finding | null;
		rationale: TribunalRationale | null;
		/** Force a fresh tribunal vote for the finding; button renders only with it. */
		onReReason?: (findingId: string) => void | Promise<void>;
	}

	let { finding, rationale, onReReason }: Props = $props();

	function onRereasonClick(): void {
		if (finding !== null) void onReReason?.(finding.id);
	}

	// Confidence is always percent text, never color-only.
	function percent(value: number): string {
		return `${Math.round(value * 100)}%`;
	}
</script>

<div class="sgh-reasoning-shell">
	{#if finding !== null}
		<div class="sgh-reasoning-finding">
			<span class="sgh-reasoning-finding-kind">{finding.kind}</span>
			<span class="sgh-reasoning-finding-notes">{finding.notes.join(', ')}</span>
		</div>
	{/if}
	{#if rationale === null}
		<p class="sgh-reasoning-unavailable">{REASONING_UNAVAILABLE}</p>
		{#if finding !== null && onReReason !== undefined}
			<button type="button" class="sgh-reasoning-rereason" onclick={onRereasonClick}>Re-reason</button>
		{/if}
	{:else}
		<div class="sgh-reasoning-verdict">Verdict: {rationale.verdict}</div>
		{#if finding !== null && onReReason !== undefined}
			<button type="button" class="sgh-reasoning-rereason" onclick={onRereasonClick}>Re-reason</button>
		{/if}
		{#each rationale.models as entry, index (entry.model + '#' + String(index))}
			<div class="sgh-reasoning-model-row">
				<span class="sgh-reasoning-model">{entry.model}</span>
				<span class="sgh-reasoning-model-verdict">{entry.verdict}</span>
				<span class="sgh-reasoning-model-confidence">{percent(entry.confidence)}</span>
				<span class="sgh-reasoning-model-rationale">{entry.rationale}</span>
			</div>
		{/each}
		<p class="sgh-reasoning-consensus">{rationale.consensus}</p>
	{/if}
</div>
