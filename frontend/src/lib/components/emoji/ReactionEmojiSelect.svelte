<script lang="ts">
	import Icon from '../ui/Icon.svelte';
	import EmojiPicture from './EmojiPicture.svelte';
	import { consumeKey, revealOption, suggestionKey } from '$lib/suggestions/navigation';
	import { _ } from '$lib/i18n';
	import { onMount, tick } from 'svelte';
	import { emojis, ensureEmojisLoaded } from '$lib/emoji-store';
	import { REACTION_EMOJI_PAGE_SIZE, filterReactionEmojis, getReactionEmojiLabel, type ReactionEmojiSource } from '$lib/reactionEmojiOptions';

	let { value, disabled = false, onchange }: {
		value: string;
		disabled?: boolean;
		onchange: (id: string) => void;
	} = $props();
	const id = $props.id();
	let open = $state(false);
	let query = $state('');
	let source = $state<ReactionEmojiSource>('all');
	let limit = $state(REACTION_EMOJI_PAGE_SIZE);
	let root = $state<HTMLDivElement>();
	let trigger = $state<HTMLButtonElement>();
	let search = $state<HTMLInputElement>();
	let results = $state<HTMLDivElement>();
	let selected = $derived($emojis.find((emoji) => emoji.id === value));
	let filtered = $derived(filterReactionEmojis($emojis, query, source));
	let visible = $derived(filtered.slice(0, limit));

	onMount(() => {
		// The bundled catalog loads when this control is reached, not on boot.
		void ensureEmojisLoaded();
	});

	async function toggle() {
		if (disabled) return;
		open = !open;
		if (open) {
			limit = REACTION_EMOJI_PAGE_SIZE;
			await tick();
			if (open) search?.focus();
		}
	}

	function close(restoreFocus = false) {
		open = false;
		if (restoreFocus) trigger?.focus();
	}

	function select(id: string) {
		if (disabled) return;
		onchange(id);
		close(true);
	}

	function handleKeydown(event: KeyboardEvent) {
		if (!open) return;
		const options = Array.from(results?.querySelectorAll<HTMLButtonElement>('[data-emoji-option]') ?? []);
		const index = options.indexOf(event.target as HTMLButtonElement);
		const action = suggestionKey(event, options.length, index, false);
		if (action === 'close') { consumeKey(event); close(true); return; }
		if (event.target !== search && index < 0) return;
		if (event.target === search && query.trim() && suggestionKey(event, options.length, 0, false) === 'accept') {
			consumeKey(event);
			select(visible[0].id);
		} else if (action && typeof action === 'object' && results) {
			consumeKey(event);
			options[action.move].focus({ preventScroll: true });
			revealOption(results, options[action.move]);
		}
	}
</script>

<svelte:window onpointerdown={(event) => {
	if (open && !root?.contains(event.target as Node)) close();
}} onblur={() => close()} />

<div class="reaction-emoji-select" bind:this={root} role="group" aria-label={$_('reaction_emoji.label')}>
	<span id={`${id}-label`} class="w-label">{$_('reaction_emoji.label')}</span>
	<button bind:this={trigger} type="button" class="w-field reaction-emoji-trigger" {disabled}
		aria-labelledby={`${id}-label ${id}-value`} aria-expanded={open} aria-controls={`${id}-options`}
		onclick={toggle} onkeydown={handleKeydown}>
		{#if selected}<EmojiPicture emoji={selected} />{/if}
		<span id={`${id}-value`}>{selected ? getReactionEmojiLabel(selected) : value ? $_('reaction_emoji.unavailable') : $_('reaction_emoji.choose')}</span>
		<Icon name="chevDown" size={16} />
	</button>
	{#if open}
		<div class="reaction-emoji-picker" id={`${id}-options`}>
			<div class="reaction-emoji-filters">
				<label class="w-field reaction-emoji-search">
					<Icon name="search" size={16} />
					<input bind:this={search} type="search" aria-label={$_('reaction_emoji.search_label')} placeholder={$_('reaction_emoji.search_placeholder')} bind:value={query}
						oninput={() => limit = REACTION_EMOJI_PAGE_SIZE} onkeydown={handleKeydown} />
				</label>
				<select class="w-field reaction-emoji-source" aria-label={$_('reaction_emoji.source_label')} bind:value={source} onchange={() => limit = REACTION_EMOJI_PAGE_SIZE} onkeydown={handleKeydown}>
					<option value="all">{$_('reaction_emoji.all')}</option><option value="bundled">{$_('reaction_emoji.builtin')}</option><option value="custom">{$_('emoji_picker.filters.custom')}</option>
				</select>
			</div>
			<div class="reaction-emoji-results" bind:this={results} role="group" aria-label={$_('reaction_emoji.matches_aria')}>
				{#each visible as emoji (emoji.id)}
					<button type="button" data-emoji-option aria-pressed={value === emoji.id} onclick={() => select(emoji.id)} onkeydown={handleKeydown}>
						<EmojiPicture {emoji} />
						<span>{getReactionEmojiLabel(emoji)}</span>
					</button>
				{:else}
					<p>{$emojis.length ? $_('reaction_emoji.no_match') : $_('reaction_emoji.none_loaded')}</p>
				{/each}
				{#if limit < filtered.length}
					<button type="button" class="reaction-emoji-more" onclick={() => limit += REACTION_EMOJI_PAGE_SIZE} onkeydown={handleKeydown}>{$_('reaction_emoji.show_more', { values: { count: filtered.length - limit } })}</button>
				{/if}
			</div>
			<div class="reaction-emoji-foot">
				<span role="status">{filtered.length === 1 ? $_('reaction_emoji.match_one', { values: { count: filtered.length } }) : $_('reaction_emoji.match_many', { values: { count: filtered.length } })}</span>
				<button type="button" class="w-btn w-btn--sm" onclick={() => close(true)} onkeydown={handleKeydown}>{$_('login.wizard.step_done')}</button>
			</div>
		</div>
	{/if}
</div>

<style>
	.reaction-emoji-select { --picture-size: 20px; }
	.reaction-emoji-select {
		display: flex;
		flex-direction: column;
		gap: 6px;
		min-width: 0;
	}
	.reaction-emoji-trigger {
		text-align: start;
		cursor: pointer;
	}
	.reaction-emoji-trigger > span {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.reaction-emoji-picker {
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
	}
	.reaction-emoji-filters {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		padding: 10px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.reaction-emoji-search {
		flex: 1 1 200px;
	}
	.reaction-emoji-source {
		flex: 0 1 160px;
	}

	.reaction-emoji-results {
		max-height: 260px;
		padding: 4px;
		overflow-y: auto;
		overscroll-behavior: contain;
	}
	.reaction-emoji-results > button {
		display: flex;
		align-items: center;
		gap: 12px;
		width: 100%;
		min-height: 34px;
		padding: 4px 8px;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--w-text);
		font: var(--w-t-ui);
		text-align: start;
		cursor: pointer;
	}
	.reaction-emoji-results > button:is(:hover, [aria-pressed='true']) {
		background: var(--w-raise);
	}
	.reaction-emoji-results > button:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	.reaction-emoji-results > button > span {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.reaction-emoji-results > .reaction-emoji-more {
		color: var(--w-mute);
	}
	.reaction-emoji-results > p {
		margin: 8px;
		color: var(--w-mute);
		font: var(--w-t-ui);
		text-wrap: pretty;
	}

	.reaction-emoji-foot {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 8px 10px;
		border-top: var(--w-bw) solid var(--w-line);
		color: var(--w-faint);
		font: var(--w-t-caption);
	}

	@media (pointer: coarse) {
		.reaction-emoji-results > button {
			min-height: 44px;
		}
	}
</style>
