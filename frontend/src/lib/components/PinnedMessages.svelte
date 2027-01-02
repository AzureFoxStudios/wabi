<script lang="ts">
	import type { Message } from '$lib/socket';
	import { togglePinMessage, userLookup, getUserByMessageAuthor } from '$lib/socket';
	import { inkFor } from '$lib/theme/identity';
	import Icon from './ui/Icon.svelte';
	import { canPinIn } from '$lib/messagePinAccess';
	import { _ } from '$lib/i18n';
	import { inFewWords } from '$lib/inFewWords';

	export let pinnedMessages: Message[];
	export let channelId: string;

	function formatTime(timestamp: number): string {
		const date = new Date(timestamp);
		return date.toLocaleTimeString(undefined, {
			hour: 'numeric',
			minute: '2-digit'
		});
	}

	function handleUnpin(messageId: string) {
		togglePinMessage(channelId, messageId);
	}
</script>

{#if pinnedMessages.length > 0}
	<section class="pins" aria-label={$_('pinned.summary.title')}>
		<div class="head">
			<Icon name="pin" size={14} />
			<span class="w-kicker">{$_('pinned.summary.title')}</span>
			<span class="w-count">{pinnedMessages.length}</span>
		</div>
		<ul>
			{#each pinnedMessages as message (message.id)}
				{@const { words, own } = $inFewWords(message, channelId)}
				<li>
					<span class="who" style={$inkFor(getUserByMessageAuthor(message, $userLookup)?.color)}>{message.user}</span>
					<span class="text" class:quiet={!own}>{words.length > 100 ? `${words.slice(0, 100)}…` : words}</span>
					<time datetime={new Date(message.timestamp).toISOString()}>{formatTime(message.timestamp)}</time>
					{#if $canPinIn(channelId, message)}
						<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => handleUnpin(message.id)} title={$_('pinned.actions.unpin_title')} aria-label={$_('chat_header.unpin_aria', { values: { user: message.user } })}><Icon name="x" size={14} /></button>
					{/if}
				</li>
			{/each}
		</ul>
	</section>
{/if}

<style>
	/* Pins sit between the masthead and the stream: quiet rows, one line each. */
	.pins {
		margin-bottom: 12px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.head {
		display: flex;
		align-items: center;
		gap: 8px;
		height: 32px;
		color: var(--w-mute);
	}
	ul {
		max-height: 176px;
		margin: 0;
		padding: 0 0 6px;
		overflow-y: auto;
		list-style: none;
	}
	li {
		display: flex;
		align-items: center;
		gap: 12px;
		min-height: 34px;
	}
	.who {
		flex: none;
		color: var(--ink, var(--w-text));
		font: var(--w-t-label);
	}
	.text {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		color: var(--w-text);
		font: var(--w-t-ui);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* Words about a pin ("Image", "Spoiler"), not its own. */
	.quiet {
		color: var(--w-mute);
	}
	time {
		flex: none;
		color: var(--w-mute);
		font: var(--w-t-mono);
	}
</style>
