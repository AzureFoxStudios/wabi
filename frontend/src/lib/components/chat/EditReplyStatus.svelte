<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { quotedWords, quoteState } from '$lib/messageQuote';
	import { isCovered } from '$lib/spoilers';
	import type { Message } from '$lib/socket';

	export let editingMessage: Message | null = null;
	/** Only an id when it is not loaded here. */
	export let replyingTo: Message | null = null;
	/** The channel hides every message. */
	export let roomCovered = false;
	export let onCancelEdit: () => void;
	export let onCancelReply: () => void;
	/** What stands in the field goes out under a cover. Files have a switch for that in their card. */
	export let covered = false;
	export let onUncover: () => void = () => {};
	$: state = replyingTo ? quoteState(replyingTo, $isCovered, roomCovered) : 'open';
	$: words = quotedWords(replyingTo?.text);
	$: loaded = replyingTo?.type !== undefined;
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
			<span class="reply-label">{loaded ? $_('chat.compose.replying_to', { values: { user: replyingTo.user || $_('messages.unknown_user') } }) : $_('chat.compose.replying_to_earlier')}</span>
			{#if loaded}<span class="reply-preview">
				{#if state === 'sealed'}
					{$_('messages.opening_encrypted')}
				{:else if state === 'covered'}
					{$_('gallery.spoiler')}
				{:else if replyingTo.text}
					{words.substring(0, 50)}{words.length > 50 ? '…' : ''}
				{:else if replyingTo.type === 'gif'}
					GIF
				{:else if replyingTo.type === 'emoji'}
					:{replyingTo.emojiName || 'sticker'}:
				{:else}
					{$_('chat.compose.attachment')}
				{/if}
			</span>{/if}
		</div>
		<button type="button" class="cancel-reply" aria-label={$_('common.cancel')} title={$_('common.cancel')} on:click={onCancelReply}><Icon name="x" size={14} /></button>
	</div>
{/if}
{#if covered && !editingMessage}
	<div class="cover-bar">
		<div class="cover-info">
			<span class="cover-label">{$_('gallery.spoiler')}</span>
			<span class="cover-hint">{$_('chat.compose.cover_hint')}</span>
		</div>
		<button type="button" class="cancel-cover" aria-label={$_('gallery.unmark_spoiler')} title={$_('gallery.unmark_spoiler')} on:click={onUncover}><Icon name="x" size={14} /></button>
	</div>
{/if}
