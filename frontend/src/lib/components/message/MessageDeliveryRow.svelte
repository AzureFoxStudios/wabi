<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { Message } from '$lib/socket-types';

	let {
		ownMessage,
		deliveryState,
		deliveryError
	}: {
		ownMessage: boolean;
		deliveryState?: Message['deliveryState'];
		deliveryError?: string;
	} = $props();

	let statusText = $derived(
		deliveryState === 'queued'
			? $_('delivery.queued')
			: deliveryState === 'sending'
			? $_('delivery.sending')
			: deliveryState === 'failed'
				? deliveryError?.trim()
					? deliveryError
					: $_('delivery.unconfirmed')
				: null
	);
</script>

{#if ownMessage && statusText}
	<div
		class="message-delivery-row"
		class:is-failed={deliveryState === 'failed'}
		role="status"
		aria-live="polite"
		aria-atomic="true"
	>
		{statusText}
	</div>
{/if}

<style>
	.message-delivery-row {
		max-width: 100%;
		margin-block: 4px;
		color: var(--w-mute);
		font: var(--w-t-small);
		overflow-wrap: anywhere;
		text-wrap: pretty;
	}
	.message-delivery-row.is-failed {
		color: var(--w-danger);
	}
</style>
