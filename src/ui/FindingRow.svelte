<script lang="ts">
	import type { Finding } from '../core/detection/types';

	interface Props {
		finding: Finding;
		onRepair: (finding: Finding) => void;
	}

	let { finding, onRepair }: Props = $props();

	// Confidence is always text (never color-only): the number a user reads.
	function percent(value: number): string {
		return `${Math.round(value * 100)}%`;
	}
</script>

<div class="sgh-finding-row">
	<span class="sgh-finding-kind">{finding.kind}</span>
	<span class="sgh-finding-confidence">{percent(finding.confidence)}</span>
	<span class="sgh-finding-notes">{finding.notes.join(', ')}</span>
	<span class="sgh-finding-explanation">{finding.explanation}</span>
	<button type="button" class="sgh-finding-repair" onclick={() => onRepair(finding)}>Repair</button>
</div>
