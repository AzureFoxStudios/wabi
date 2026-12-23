<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { createEventDispatcher } from 'svelte';
	import { _ } from '$lib/i18n';
	import type { Emoji } from '$lib/socket';
	import EmptyState from '../ui/EmptyState.svelte';
	import Icon from '../ui/Icon.svelte';

	const dispatch = createEventDispatcher<{
		select: { emoji: Emoji };
		favorite: { emoji: Emoji };
	}>();

	export let emojis: Emoji[] = [];
	export let stickerMode = false;
	export let favoriteIds: string[] = [];
	export let emptyTitle = '';
	export let emptyHint = '';

	const PAGE_SIZE = 96;
	let renderLimit = PAGE_SIZE;

	$: visibleEmojis = emojis.slice(0, renderLimit);
	$: renderLimit = Math.min(Math.max(PAGE_SIZE, renderLimit), emojis.length || PAGE_SIZE);

	function labelFor(emoji: Emoji): string {
		return emoji.displayName?.trim() || emoji.name.replace(/[_-]+/g, ' ');
	}

	function handleScroll(event: Event) {
		const target = event.currentTarget as HTMLElement;
		const nearBottom = target.scrollTop + target.clientHeight >= target.scrollHeight - 180;
		if (nearBottom && renderLimit < emojis.length) {
			renderLimit = Math.min(emojis.length, renderLimit + PAGE_SIZE);
		}
	}

	export function resetPagination() {
		renderLimit = PAGE_SIZE;
	}
</script>

<div class="emoji-grid" class:sticker-grid={stickerMode} on:scroll={handleScroll}>
	{#if emojis.length === 0}
		<div class="emoji-empty"><EmptyState icon="smile" as="p" title={emptyTitle} text={emptyHint} /></div>
	{:else}
		{#each visibleEmojis as emoji (emoji.id)}
			{@const name = labelFor(emoji)}
			{@const starred = favoriteIds.includes(emoji.id)}
			<div class="emoji-cell">
				<button
					type="button"
					class="emoji-btn"
					on:click={() => dispatch('select', { emoji })}
					title={`${name}${emoji.artist ? ` · ${emoji.artist}` : ''}`}
					aria-label={$_(stickerMode ? 'emoji_ui.send_sticker' : 'emoji_ui.use_emoji', { values: { name } })}
				>
					<img src={shownUrl(emoji.url)} alt="" loading="lazy" decoding="async" />
					{#if stickerMode}<span>{name}</span>{/if}
				</button>
				<button
					type="button"
					class="favorite-btn"
					aria-pressed={starred}
					on:click|stopPropagation={() => dispatch('favorite', { emoji })}
					aria-label={$_('emoji_ui.favorite_toggle', { values: { name } })}
					title={$_(starred ? 'emoji_ui.unfavorite' : 'emoji_ui.favorite')}
				>
					<Icon name="star" size={12} />
				</button>
			</div>
		{/each}
		{#if renderLimit < emojis.length}
			<button class="w-btn w-btn--quiet emoji-load-more" type="button" on:click={() => (renderLimit = Math.min(emojis.length, renderLimit + PAGE_SIZE))}>
				{$_('emoji_picker.load_more', { values: { remaining: (emojis.length - renderLimit).toLocaleString() } })}
			</button>
		{/if}
	{/if}
</div>

<style>
	.emoji-grid {
		flex: 1;
		min-width: 0;
		min-height: 0;
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(44px, 1fr));
		align-content: start;
		gap: 2px;
		padding: 8px 10px 12px;
		overflow: hidden auto;
		overscroll-behavior: contain;
	}
	.sticker-grid {
		grid-template-columns: repeat(auto-fill, minmax(92px, 1fr));
		gap: 4px;
	}

	.emoji-cell {
		position: relative;
		min-width: 0;
	}

	.emoji-btn {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 6px;
		width: 100%;
		height: 44px;
		padding: 0;
		border: 0;
		border-radius: var(--radius-md);
		background: none;
		color: var(--w-mute);
		font: var(--w-t-caption);
		cursor: pointer;
		transition: background-color var(--w-dur-1) var(--w-ease);
	}
	.emoji-btn:hover {
		background: var(--w-raise);
		color: var(--w-text);
	}
	.emoji-btn:focus-visible,
	.favorite-btn:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	.emoji-btn img {
		width: 28px;
		height: 28px;
		object-fit: contain;
	}
	.sticker-grid .emoji-btn {
		height: 100px;
		padding: 0 6px;
	}
	.sticker-grid .emoji-btn img {
		width: 60px;
		height: 60px;
	}
	.emoji-btn span {
		width: 100%;
		overflow: hidden;
		text-align: center;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.favorite-btn {
		position: absolute;
		top: 0;
		right: 0;
		display: grid;
		place-items: center;
		width: 18px;
		height: 18px;
		padding: 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--w-faint);
		opacity: 0;
		cursor: pointer;
		transition:
			color var(--w-dur-1) var(--w-ease),
			opacity var(--w-dur-1) var(--w-ease);
	}
	.emoji-cell:is(:hover, :focus-within) .favorite-btn,
	.favorite-btn[aria-pressed='true'] {
		opacity: 1;
	}
	.favorite-btn:hover {
		color: var(--w-text);
	}
	.favorite-btn[aria-pressed='true'] {
		color: var(--w-sig);
	}
	.favorite-btn[aria-pressed='true'] :global(path) {
		fill: currentColor;
	}

	.emoji-empty {
		grid-column: 1 / -1;
		padding: 24px 8px;
	}

	.emoji-load-more {
		grid-column: 1 / -1;
		justify-self: center;
		margin-top: 8px;
	}

	@media (hover: none) {
		.favorite-btn {
			opacity: 1;
		}
	}
</style>
