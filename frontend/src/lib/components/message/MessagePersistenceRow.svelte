<script lang="ts">
	import { _ } from '$lib/i18n';

	let {
		persistenceState,
		persistenceError
	}: {
		persistenceState: 'failed' | 'retrying';
		persistenceError?: string;
	} = $props();
</script>

{#if persistenceState === 'failed' || persistenceState === 'retrying'}
	<div
		class="message-persistence-row"
		role="status"
		aria-live="polite"
		aria-atomic="true"
	>
		{$_('delivery.save_unconfirmed')}
		{#if persistenceError?.trim()}{persistenceError}{/if}
		{$_('delivery.check_history')}
	</div>
{/if}

<style>
	.message-persistence-row {
		max-width: 100%;
		margin-block: 4px;
		color: var(--w-mute);
		font: var(--w-t-small);
		overflow-wrap: anywhere;
		text-wrap: pretty;
	}
</style>
