<script lang="ts">
	import { createEventDispatcher, onMount } from 'svelte';
	import { emojis, ensureEmojisLoaded } from '$lib/emoji-store';
	import type { Emoji } from '$lib/socket';
	import { _ } from '$lib/i18n';
	import {
		ESSENTIAL_EMOJI_GROUPS,
		filterEmojiLibrary,
		getBuiltInStickerGroups,
		getCommunityGroups,
		getEssentialEmojiCount,
		type EmojiLibraryCollection,
		type EmojiLibraryGroupOption
	} from '$lib/emoji-library';
	import GifPicker from './emoji/GifPicker.svelte';
	import EmojiGrid from './emoji/EmojiGrid.svelte';
	import Icon from './ui/Icon.svelte';

	const dispatch = createEventDispatcher<{
		select: { emoji: Emoji };
		gif: string;
		close: void;
	}>();

	const PREFS_KEY = 'wabi.emojiPicker.preferences.v2';
	const MAX_RECENT = 30;

	interface PickerPreferences {
		recentIds: string[];
		favoriteIds: string[];
		emojiCollection?: EmojiLibraryCollection;
		stickerCollection?: EmojiLibraryCollection;
	}

	interface CollectionOption {
		id: EmojiLibraryCollection;
		label: string;
		count?: number;
	}

	let pickerMode = $state<'emoji' | 'sticker' | 'gif'>('emoji');
	let emojiCollection = $state<EmojiLibraryCollection>('essentials');
	let stickerCollection = $state<EmojiLibraryCollection>('built-in');
	let selectedGroup = $state('all');
	let searchQuery = $state('');
	let recentIds = $state<string[]>([]);
	let favoriteIds = $state<string[]>([]);
	let emojiGridRef = $state<EmojiGrid>();

	const searching = $derived(searchQuery.trim() !== '');
	const emojiCatalog = $derived($emojis.filter((emoji) => (emoji.type || 'emoji') === 'emoji'));
	const stickerCatalog = $derived($emojis.filter((emoji) => (emoji.type || 'emoji') === 'sticker'));
	const activeMode = $derived<'emoji' | 'sticker'>(pickerMode === 'sticker' ? 'sticker' : 'emoji');
	const activeCollection = $derived(activeMode === 'sticker' ? stickerCollection : emojiCollection);
	const groupOptions = $derived(resolveGroupOptions());
	// A folder can disappear with its last emoji while it is selected.
	const activeGroup = $derived(groupOptions.some((option) => option.id === selectedGroup) ? selectedGroup : 'all');
	const filteredEmojis = $derived(pickerMode === 'gif'
		? []
		: filterEmojiLibrary($emojis, {
			mode: activeMode,
			collection: activeCollection,
			query: searchQuery,
			recentIds,
			favoriteIds,
			group: activeGroup === 'all' ? undefined : activeGroup
		}));
	const collectionOptions = $derived(resolveCollectionOptions());
	const note = $derived(resolveNote());
	const emptyCopy = $derived(resolveEmptyCopy());

	onMount(() => {
		// The bundled catalog loads on first picker open, not on boot.
		void ensureEmojisLoaded();
		try {
			const raw = localStorage.getItem(PREFS_KEY);
			if (!raw) return;
			const parsed = JSON.parse(raw) as Partial<PickerPreferences>;
			if (Array.isArray(parsed.recentIds)) recentIds = parsed.recentIds.filter((id): id is string => typeof id === 'string').slice(0, MAX_RECENT);
			if (Array.isArray(parsed.favoriteIds)) favoriteIds = parsed.favoriteIds.filter((id): id is string => typeof id === 'string');
			if (parsed.emojiCollection && ['essentials', 'recent', 'favorites', 'community', 'library'].includes(parsed.emojiCollection)) {
				emojiCollection = parsed.emojiCollection;
			}
			if (parsed.stickerCollection && ['built-in', 'recent', 'favorites', 'community', 'all'].includes(parsed.stickerCollection)) {
				stickerCollection = parsed.stickerCollection;
			}
		} catch (error) {
			console.warn('[emoji-picker] Failed to restore local picker preferences:', error);
		}
	});

	function savePreferences(): void {
		if (typeof localStorage === 'undefined') return;
		const value: PickerPreferences = { recentIds, favoriteIds, emojiCollection, stickerCollection };
		try {
			localStorage.setItem(PREFS_KEY, JSON.stringify(value));
		} catch (error) {
			console.warn('[emoji-picker] Failed to save local picker preferences:', error);
		}
	}

	function resolveCollectionOptions(): CollectionOption[] {
		const catalog = activeMode === 'sticker' ? stickerCatalog : emojiCatalog;
		const custom = catalog.filter((emoji) => emoji.isCustom || emoji.source === 'custom').length;
		const ids = new Set(catalog.map((emoji) => emoji.id));
		const kept = (list: string[]) => list.filter((id) => ids.has(id)).length;
		const mine: CollectionOption[] = [
			{ id: 'recent', label: $_('shortcuts.recent'), count: kept(recentIds) },
			{ id: 'favorites', label: $_('emoji_ui.favorites'), count: kept(favoriteIds) },
			{ id: 'community', label: $_('folio.groups.community'), count: custom }
		];
		return activeMode === 'sticker'
			? [{ id: 'built-in', label: $_('emoji_ui.starter_pack'), count: catalog.length - custom }, ...mine, { id: 'all', label: $_('emoji_ui.all_stickers'), count: catalog.length }]
			: [{ id: 'essentials', label: $_('emoji_ui.essentials'), count: getEssentialEmojiCount(catalog) }, ...mine, { id: 'library', label: $_('emoji_ui.full_library'), count: catalog.length - custom }];
	}

	function resolveGroupOptions(): EmojiLibraryGroupOption[] {
		if (searching || pickerMode === 'gif') return [];
		if (activeCollection === 'essentials') return ESSENTIAL_EMOJI_GROUPS.map(({ id, label }) => ({ id, label }));
		if (activeCollection === 'built-in') return getBuiltInStickerGroups(stickerCatalog);
		if (activeCollection === 'community') return getCommunityGroups($emojis, activeMode);
		return [];
	}

	function setMode(mode: 'emoji' | 'sticker' | 'gif') {
		pickerMode = mode;
		searchQuery = '';
		selectedGroup = 'all';
		emojiGridRef?.resetPagination();
	}

	function setCollection(collection: EmojiLibraryCollection) {
		if (pickerMode === 'sticker') stickerCollection = collection;
		else emojiCollection = collection;
		searchQuery = '';
		selectedGroup = 'all';
		emojiGridRef?.resetPagination();
		savePreferences();
	}

	function setGroup(group: string) {
		selectedGroup = group;
		emojiGridRef?.resetPagination();
	}

	function clearSearch() {
		searchQuery = '';
		emojiGridRef?.resetPagination();
	}

	function handleSelect(emoji: Emoji) {
		recentIds = [emoji.id, ...recentIds.filter((id) => id !== emoji.id)].slice(0, MAX_RECENT);
		savePreferences();
		dispatch('select', { emoji });
	}

	function toggleFavorite(emoji: Emoji) {
		favoriteIds = favoriteIds.includes(emoji.id)
			? favoriteIds.filter((id) => id !== emoji.id)
			: [emoji.id, ...favoriteIds];
		savePreferences();
	}

	/** Only what the collection tabs do not already say: search counts, and where a list is kept. */
	function resolveNote(): string {
		if (searching) {
			const kind = activeMode === 'sticker' ? $_('emoji_tab.kind_stickers') : $_('message_content.emoji_alt');
			return filteredEmojis.length === 1 ? $_('emoji_ui.one_result', { values: { kind } }) : $_('emoji_ui.many_results', { values: { count: filteredEmojis.length.toLocaleString(), kind } });
		}
		return activeCollection === 'recent' || activeCollection === 'favorites' ? $_('emoji_ui.stored_here') : '';
	}

	function resolveEmptyCopy(): { title: string; hint: string } {
		if (searching) {
			return { title: $_('emoji_ui.no_match'), hint: $_('emoji_ui.no_match_hint') };
		}
		if (activeCollection === 'recent') return { title: $_('emoji_ui.no_recent'), hint: $_('emoji_ui.no_recent_hint') };
		if (activeCollection === 'favorites') return { title: $_('emoji_ui.no_favorites'), hint: $_('emoji_ui.no_favorites_hint') };
		if (activeCollection === 'community') return { title: $_('emoji_ui.no_community', { values: { kind: activeMode === 'sticker' ? $_('emoji_tab.kind_stickers') : $_('message_content.emoji_alt') } }), hint: $_('emoji_ui.no_community_hint') };
		return { title: $_('emoji_ui.no_found', { values: { kind: activeMode === 'sticker' ? $_('emoji_tab.kind_stickers') : $_('message_content.emoji_alt') } }), hint: $_('emoji_ui.no_found_hint') };
	}
</script>

<div class="emoji-picker" role="dialog" aria-label={$_('emoji_ui.label')}>
	<div class="picker-head">
		<div class="picker-tabs" role="tablist" aria-label={$_('emoji_ui.reaction_type')}>
			<button type="button" role="tab" aria-selected={pickerMode === 'emoji'} class="picker-tab" onclick={() => setMode('emoji')}>{$_('emoji_picker.tabs.emojis')}</button>
			<button type="button" role="tab" aria-selected={pickerMode === 'sticker'} class="picker-tab" onclick={() => setMode('sticker')}>{$_('emoji_picker.tabs.stickers')}</button>
			<button type="button" role="tab" aria-selected={pickerMode === 'gif'} class="picker-tab" onclick={() => setMode('gif')}>{$_('emoji_picker.tabs.gifs')}</button>
		</div>
		<button type="button" class="w-ibtn w-ibtn--sm" onclick={() => dispatch('close')} aria-label={$_('common.close')} title={$_('common.close')}><Icon name="x" size={16} /></button>
	</div>

	{#if pickerMode === 'gif'}
		<GifPicker on:select={(e) => dispatch('gif', e.detail)} />
	{:else}
		<div class="w-field search-box">
			<Icon name="search" size={16} />
			<input
				type="search"
				placeholder={pickerMode === 'sticker' ? $_('emoji_ui.search_stickers_placeholder') : $_('emoji_ui.search_emoji_placeholder')}
				bind:value={searchQuery}
				oninput={() => emojiGridRef?.resetPagination()}
				aria-label={pickerMode === 'sticker' ? $_('emoji_ui.search_stickers') : $_('reaction_emoji.search_label')}
			/>
			{#if searchQuery}
				<button type="button" class="w-ibtn w-ibtn--sm" onclick={clearSearch} aria-label={$_('wiki.clear_search')}><Icon name="x" size={14} /></button>
			{/if}
		</div>

		<div class="picker-collections" role="group" aria-label={$_('emoji_ui.collections')}>
			{#each collectionOptions as option (option.id)}
				<button
					type="button"
					class="picker-collection"
					aria-pressed={activeCollection === option.id && !searching}
					onclick={() => setCollection(option.id)}
				>
					{option.label}
					{#if option.count}<small>{option.count.toLocaleString()}</small>{/if}
				</button>
			{/each}
		</div>

		{#if groupOptions.length > 0}
			<div class="picker-groups" role="group" aria-label={$_('emoji_ui.groups')}>
				<button type="button" class="picker-group" aria-pressed={activeGroup === 'all'} onclick={() => setGroup('all')}>{$_('emoji_picker.filters.all')}</button>
				{#each groupOptions as group (group.id)}
					<button type="button" class="picker-group" aria-pressed={activeGroup === group.id} onclick={() => setGroup(group.id)}>{group.label}</button>
				{/each}
			</div>
		{/if}

		<EmojiGrid
			bind:this={emojiGridRef}
			emojis={filteredEmojis}
			stickerMode={pickerMode === 'sticker'}
			{favoriteIds}
			emptyTitle={emptyCopy.title}
			emptyHint={emptyCopy.hint}
			on:select={(e) => handleSelect(e.detail.emoji)}
			on:favorite={(e) => toggleFavorite(e.detail.emoji)}
		/>

		{#if note}<p class="picker-note" role="status">{note}</p>{/if}
	{/if}
</div>

<style>
	.emoji-picker {
		position: absolute;
		bottom: 56px;
		right: 16px;
		z-index: var(--z-popout);
		display: flex;
		flex-direction: column;
		width: min(480px, calc(100vw - 32px));
		height: 520px;
		max-height: min(72vh, 620px);
		overflow: hidden;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg2);
		box-shadow: var(--w-shadow);
		color: var(--w-text);
	}
	:global(:root[data-mode='light']) .emoji-picker {
		background: var(--w-lift);
	}

	.picker-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex: none;
		height: 44px;
		padding: 0 10px 0 16px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}

	.picker-tabs {
		display: flex;
		align-self: stretch;
		gap: 20px;
	}
	.picker-tab {
		position: relative;
		padding: 0;
		border: 0;
		background: none;
		color: var(--w-mute);
		font: var(--w-t-label);
		cursor: pointer;
		transition: color var(--w-dur-1) var(--w-ease);
	}
	.picker-tab:hover,
	.picker-tab[aria-selected='true'] {
		color: var(--w-text);
	}
	.picker-tab[aria-selected='true']::after {
		content: '';
		position: absolute;
		inset: auto 0 calc(-1 * var(--w-bw));
		height: 2px;
		background: var(--w-sig);
	}

	.search-box {
		flex: none;
		width: auto;
		margin: 12px 16px 8px;
	}
	/* The clear button beside it does what the browser's own mark does. */
	.search-box input::-webkit-search-cancel-button {
		display: none;
	}
	.search-box .w-ibtn {
		margin-right: -4px;
	}

	.picker-collections,
	.picker-groups {
		display: flex;
		flex: none;
		overflow-x: auto;
		overflow-y: hidden;
		scrollbar-width: none;
	}
	.picker-collections {
		gap: 2px;
		padding: 0 8px 8px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.picker-groups {
		gap: 14px;
		padding: 8px 16px 0;
	}

	.picker-collection,
	.picker-group {
		flex: none;
		border: 0;
		background: none;
		color: var(--w-mute);
		white-space: nowrap;
		cursor: pointer;
		transition:
			color var(--w-dur-1) var(--w-ease),
			background-color var(--w-dur-1) var(--w-ease);
	}
	.picker-collection {
		display: flex;
		align-items: baseline;
		gap: 6px;
		height: 28px;
		padding: 0 8px;
		border-radius: var(--radius-sm);
		font: var(--w-t-label-sm);
		line-height: 28px;
	}
	.picker-collection small {
		color: var(--w-faint);
		font: var(--w-t-micro);
		font-family: var(--w-mono);
	}
	.picker-collection[aria-pressed='true'] {
		background: var(--w-raise);
	}
	.picker-group {
		height: 24px;
		padding: 0;
		font: var(--w-t-caption);
	}
	.picker-group[aria-pressed='false'] {
		color: var(--w-faint);
	}
	.picker-collection:is(:hover, [aria-pressed='true']),
	.picker-group:is(:hover, [aria-pressed='true']) {
		color: var(--w-text);
	}
	:is(.picker-tab, .picker-collection, .picker-group):focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}

	.picker-note {
		flex: none;
		margin: 0;
		padding: 7px 16px;
		border-top: var(--w-bw) solid var(--w-line);
		color: var(--w-faint);
		font: var(--w-t-caption);
	}

	/* At a message the popover places the picker; the corner placement above is the composer's. */
	:global(.reaction-picker-anchor) .emoji-picker {
		position: static;
		width: min(440px, calc(100vw - 24px));
		height: min(500px, calc(100dvh - 88px));
		max-height: calc(100dvh - 88px);
	}

	@media (max-width: 640px) {
		.emoji-picker {
			position: fixed;
			inset: auto 8px 56px;
			width: auto;
			height: min(62vh, 520px);
			max-height: none;
		}
	}

	@media (pointer: coarse) {
		.picker-collection {
			height: 40px;
			padding: 0 10px;
			line-height: 40px;
		}
		.picker-group {
			height: 40px;
		}
		.picker-groups {
			padding-top: 0;
		}
	}
</style>
