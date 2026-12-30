<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { Message } from '$lib/socket-types';
	import type { UnsentActs } from '$lib/unsentActions';

	let {
		ownMessage,
		deliveryState,
		deliveryOutcome,
		deliveryError,
		acts = null
	}: {
		ownMessage: boolean;
		deliveryState?: Message['deliveryState'];
		deliveryOutcome?: Message['deliveryOutcome'];
		deliveryError?: string;
		/** What its writer can do with it while the server does not have it. */
		acts?: UnsentActs | null;
	} = $props();

	let statusText = $derived(
		deliveryState === 'queued'
			? $_('delivery.queued')
			: deliveryState === 'sending'
				? $_(deliveryOutcome === 'unknown' ? 'delivery.checking' : 'delivery.sending')
				: deliveryState === 'failed'
					? deliveryError?.trim() || $_('delivery.unconfirmed')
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
	{#if acts}
		<div class="message-delivery-acts">
			{#if acts.tryAgain}<button type="button" class="w-btn w-btn--sm" onclick={acts.tryAgain}>{$_('delivery.try_again')}</button>{/if}
			{#if acts.edit}<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={acts.edit}>{$_('delivery.edit')}</button>{/if}
			{#if acts.copy}<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={acts.copy}>{$_('delivery.copy')}</button>{/if}
			{#if acts.remove}<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={acts.remove}>{$_('delivery.remove')}</button>{/if}
			{#if acts.discard}<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={acts.discard}>{$_('common.discard')}</button>{/if}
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
	/* A quiet button has no edge to see, so its word stands under the words above. */
	.message-delivery-acts > .w-btn--quiet:first-child {
		margin-inline-start: calc(-10px - var(--w-bw));
	}
	.message-delivery-row.is-failed {
		color: var(--w-danger);
	}
</style>
