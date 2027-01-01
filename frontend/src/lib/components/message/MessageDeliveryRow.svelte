<script lang="ts">
	import { passFocusOn } from '$lib/actions/passFocusOn';
	import { _ } from '$lib/i18n';
	import { connected } from '$lib/socketConnectionState';
	import type { Message } from '$lib/socket-types';
	import type { UnsentActs } from '$lib/unsentActions';

	let {
		ownMessage,
		deliveryState,
		deliveryOutcome,
		deliveryError,
		words = null,
		about,
		acts = null
	}: {
		ownMessage: boolean;
		deliveryState?: Message['deliveryState'];
		deliveryOutcome?: Message['deliveryOutcome'];
		deliveryError?: string;
		/** What did not get through, for an edit: the message above still has its old words. */
		words?: string | null;
		/** The id of the words the buttons are about, where a list holds many such rows. */
		about?: string;
		/** What its writer can do with it while the server does not have it. */
		acts?: UnsentActs | null;
	} = $props();

	let statusText = $derived(
		deliveryState === 'queued'
			? $_($connected ? 'delivery.waiting' : 'delivery.queued')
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
	{#if words}<p class="message-delivery-words">{words}</p>{/if}
	{#if acts}
		<div class="message-delivery-acts" use:passFocusOn>
			{#if acts.tryAgain}<button type="button" class="w-btn w-btn--sm" aria-describedby={about} onclick={acts.tryAgain}>{$_('delivery.try_again')}</button>{/if}
			{#if acts.edit}<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-describedby={about} onclick={acts.edit}>{$_('delivery.edit')}</button>{/if}
			{#if acts.copy}<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-describedby={about} onclick={acts.copy}>{$_('delivery.copy')}</button>{/if}
			{#if acts.remove}<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-describedby={about} onclick={acts.remove}>{$_('delivery.remove')}</button>{/if}
			{#if acts.discard}<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-describedby={about} onclick={acts.discard}>{$_('common.discard')}</button>{/if}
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
	.message-delivery-words {
		display: -webkit-box;
		overflow: hidden;
		margin-block: 4px 8px;
		padding-inline-start: 12px;
		border-inline-start: 2px solid var(--w-line-strong);
		color: var(--w-text);
		font: var(--w-t-chat);
		overflow-wrap: anywhere;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 3;
		line-clamp: 3;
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
