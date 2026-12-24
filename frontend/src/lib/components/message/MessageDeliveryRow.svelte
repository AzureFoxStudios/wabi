<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { Message } from '$lib/socket-types';

	let {
		ownMessage,
		deliveryState,
		deliveryError,
		onTakeBack,
		onRemove
	}: {
		ownMessage: boolean;
		deliveryState?: Message['deliveryState'];
		deliveryError?: string;
		/** The server does not have it: its text can go back into the message box … */
		onTakeBack?: () => void;
		/** … or the row can go, here only. */
		onRemove?: () => void;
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
	{#if deliveryState === 'failed' && onRemove}
		<div class="message-delivery-acts">
			{#if onTakeBack}<button type="button" class="w-btn w-btn--sm" onclick={onTakeBack}>{$_('delivery.take_back')}</button>{/if}
			<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={onRemove}>{$_('delivery.remove')}</button>
		</div>
	{/if}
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
	.message-delivery-acts {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		margin-block: 4px 6px;
	}
	.message-delivery-row.is-failed {
		color: var(--w-danger);
	}
</style>
