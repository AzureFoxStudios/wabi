<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { inFewWords } from '$lib/inFewWords';
	import { quoteState } from '$lib/messageQuote';
	import { isCovered } from '$lib/spoilers';
	import type { Message } from '$lib/socket';

	export let editingMessage: Message | null = null;
	export let replyingTo: Message | null = null;
	/** The channel hides every message. */
	export let roomCovered = false;
	export let onCancelEdit: () => void;
	export let onCancelReply: () => void;
	$: words = !replyingTo ? '' : quoteState(replyingTo, $isCovered, roomCovered) === 'covered' ? $_('gallery.spoiler') : $inFewWords(replyingTo, '').words;
</script>

{#if editingMessage}
	<div class="edit-bar">
		<div class="edit-info">
			<span class="edit-label">{$_('chat.compose.editing')}</span>
			<span class="edit-hint">{$_('chat.compose.escape_to_cancel')}</span>
		</div>
		<button type="button" class="cancel-edit" aria-label={$_('common.cancel')} title={$_('common.cancel')} on:click={onCancelEdit}><Icon name="x" size={14} /></button>
	</div>
{:else if replyingTo}
	<div class="reply-bar">
		<div class="reply-info">
			<span class="reply-label">{$_('chat.compose.replying_to', { values: { user: replyingTo.user } })}</span>
			<span class="reply-preview">{words.substring(0, 50)}{words.length > 50 ? '…' : ''}</span>
		</div>
		<button type="button" class="cancel-reply" aria-label={$_('common.cancel')} title={$_('common.cancel')} on:click={onCancelReply}><Icon name="x" size={14} /></button>
	</div>
{/if}
