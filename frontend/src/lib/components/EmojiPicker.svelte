<script lang="ts">
	import { createEventDispatcher, onDestroy, onMount, tick } from 'svelte';
	import { packs, bundledStickers, type Pack } from '$lib/stickers/catalog';
	import { automaticMotion, expressionScope, playback, setPlayback } from '$lib/stickers/preferences';
	import { enableStickerSound } from '$lib/stickers/sound';
	import { consumeKey } from '$lib/suggestions/navigation';
	import { emojiSections, EMOJI_GROUPS, type EmojiSectionId } from '$lib/emojiGroups';
	import { emojiCharacter } from '$lib/builtInEmoji';
	import { emojis, ensureEmojisLoaded } from '$lib/emoji-store';
	import type { Emoji } from '$lib/socket';
	import { _ } from '$lib/i18n';
	import {
		prepareEmojiSearch,
		filterEmojiLibrary,
		skinTones,
		asksForTone,
		getBuiltInStickerGroups,
		getCommunityGroups,
		type EmojiLibraryCollection,
		type EmojiLibraryGroupOption
	} from '$lib/emoji-library';
	import GifPicker from './emoji/GifPicker.svelte';
	import EmojiGrid from './emoji/EmojiGrid.svelte';
	import Icon from './ui/Icon.svelte';

	let { reactionsOnly = false }: { reactionsOnly?: boolean } = $props();

	const dispatch = createEventDispatcher<{
		select: { emoji: Emoji };
		gif: string;
		close: void;
	}>();

	const PREFS_KEY = 'wabi.emojiPicker.preferences.v3.';
	const MAX_RECENT = 30;

	interface PickerPreferences {
		recentIds: string[];
		favoriteIds: string[];
		stickerCollection?: EmojiLibraryCollection;
	}

	interface CollectionOption {
		id: EmojiLibraryCollection;
		label: string;
		count?: number;
	}

	let pickerMode = $state<'emoji' | 'sticker' | 'gif'>('emoji');
	let activeSection = $state('');
	let folder = $state('');
	const jumps = new Map<string, string | null>(EMOJI_GROUPS.map(group => [group.id, emojiCharacter(group.icon)]));
	function groupLabel(id: EmojiSectionId): string {
		switch (id) {
			case 'recent': return $_('shortcuts.recent');
			case 'favorites': return $_('emoji_ui.favorites');
			case 'community': return $_('folio.groups.community');
			default: return $_('expressions.' + id);
		}
	}
	let stickerCollection = $state<EmojiLibraryCollection>('pack');
	let showPlayback = $state(false);
	let search = $state<HTMLInputElement>();
	let downloading = $state(false);
	let downloadFailed = $state(false);
	let request: AbortController | undefined;
	onDestroy(() => request?.abort());
	async function savePack(pack: Pack) {
		if (downloading) return;
		const controller = new AbortController();
		request = controller;
		downloading = true;
		downloadFailed = false;
		const timeout = setTimeout(() => controller.abort(), 30000);
		try {
			const { downloadPack } = await import('$lib/stickers/download');
			await downloadPack(pack, controller.signal);
		} catch {
			downloadFailed = true;
		} finally {
			clearTimeout(timeout);
			controller.abort();
			downloading = false;
		}
	}

	function onKey(event: KeyboardEvent) {
		if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
		if (event.key === 'Escape') {
			consumeKey(event);
			if (showPlayback) showPlayback = false;
			else if (editFavorites) editFavorites = false;
			else if (shownTones.length) emojiGridRef?.closeTones();
			else if (searchQuery) clearSearch();
			else dispatch('close');
		} else if (event.target === search) emojiGridRef?.handleKey(event);
	}
	let selectedGroup = $state('all');
	let searchQuery = $state('');
	let recentIds = $state<string[]>([]);
	let editFavorites = $state(false);
	let favoriteIds = $state<string[]>([]);
	let emojiGridRef = $state<EmojiGrid>();

	const searching = $derived(searchQuery.trim() !== '');
	const browsing = $derived(pickerMode === 'emoji' && !searching);
	const folders = $derived(browsing ? getCommunityGroups($emojis, 'emoji') : []);
	const selectedFolder = $derived(folders.some(group => group.id === folder) ? folder : '');
	const sections = $derived(browsing ? emojiSections($emojis, { recentIds, favoriteIds }).map(section => {
		if (section.id !== 'community' || !selectedFolder) return section;
		return { ...section, items: section.items.filter(item => (item.category?.trim() || 'custom') === selectedFolder) };
	}) : []);
	const headings = $derived(sections.map(({ id, items }) => ({ id, label: groupLabel(id), count: items.length })));
	/** On a phone the groups are one row. If more come than fit, one stands cut in half at the edge, so people see that it goes on. */
	let jumpRow = $state<HTMLDivElement>();
	let jumpRoom = $state(0);
	const jumpWidth = $derived(jumpRoom && headings.length * 36 > jumpRoom ? jumpRoom / (Math.floor(jumpRoom / 36 - 0.5) + 0.5) : 36);
	$effect(() => {
		const row = jumpRow, now = row?.querySelector<HTMLElement>('[data-jump="' + activeSection + '"]');
		if (row && now && jumpWidth) row.scrollLeft = now.offsetLeft - row.offsetLeft - (row.clientWidth - now.offsetWidth) / 2;
	});
	const stickerCatalog = $derived($emojis.filter((emoji) => (emoji.type || 'emoji') === 'sticker'));
	const activeMode = $derived<'emoji' | 'sticker'>(pickerMode === 'sticker' ? 'sticker' : 'emoji');
	const activeCollection = $derived(activeMode === 'sticker' ? stickerCollection : 'all');
	const groupOptions = $derived(resolveGroupOptions());
	// A folder can disappear with its last emoji while it is selected.
	const activeGroup = $derived(groupOptions.some((option) => option.id === selectedGroup) ? selectedGroup : 'all');
	const selectedPack = $derived(activeMode === 'sticker' && activeCollection === 'pack' && !searching
		? packs.find(pack => pack.id === activeGroup) ?? packs[0] : null);
	/** The sign whose skin tones stand open behind it. */
	let openTones = $state('');
	$effect(() => { void searchQuery; openTones = ''; });
	const tonesOf = $derived(searching && activeMode === 'emoji' && !asksForTone(searchQuery) ? skinTones($emojis) : null);
	const found = $derived(pickerMode === 'gif' || browsing ? [] : filterEmojiLibrary($emojis, {
		mode: activeMode,
		collection: activeCollection,
		query: searchQuery,
		recentIds,
		favoriteIds,
		group: selectedPack?.id ?? (activeGroup === 'all' ? undefined : activeGroup)
	}));
	const shownTones = $derived(found.flatMap(emoji => emoji.id === openTones ? tonesOf?.(emoji) ?? [] : []));
	const tones = $derived(tonesOf ? {
		behind: (emoji: Emoji) => (tonesOf?.(emoji) ?? []).length > 0,
		open: openTones,
		shown: new Set(shownTones.map(emoji => emoji.id)),
		toggle: (emoji: Emoji) => { openTones = openTones === emoji.id ? '' : emoji.id; }
	} : undefined);
	const filteredEmojis = $derived(pickerMode === 'gif'
		? []
		: browsing ? sections.flatMap(section => section.items) : found.flatMap(emoji => emoji.id === openTones ? [emoji, ...shownTones] : emoji));
	const collectionOptions = $derived(resolveCollectionOptions());
	const note = $derived(resolveNote());
	const emptyCopy = $derived(resolveEmptyCopy());

	onMount(() => {
		// The bundled catalog loads on first picker open, not on boot.
		void ensureEmojisLoaded();
		// After what holds it has come up: nothing in a closed popover takes the focus, and Escape went nowhere.
		if (window.matchMedia('(pointer: fine)').matches) void tick().then(() => search?.focus({ preventScroll: true }));
	});

	$effect(() => prepareEmojiSearch($emojis));

	$effect(() => {
		const scope = $expressionScope;
		recentIds = [];
		favoriteIds = [];
		folder = '';
		stickerCollection = 'pack';
		if (!scope) return;
		try {
			const raw = localStorage.getItem(PREFS_KEY + scope);
			if (!raw) return;
			const parsed = JSON.parse(raw) as Partial<PickerPreferences>;
			if (Array.isArray(parsed.recentIds)) recentIds = parsed.recentIds.filter((id): id is string => typeof id === 'string').slice(0, MAX_RECENT);
			if (Array.isArray(parsed.favoriteIds)) favoriteIds = parsed.favoriteIds.filter((id): id is string => typeof id === 'string');
			if (parsed.stickerCollection && ['pack', 'built-in', 'recent', 'favorites', 'community', 'all'].includes(parsed.stickerCollection)) {
				stickerCollection = parsed.stickerCollection;
			}
		} catch (error) {
			console.warn('[emoji-picker] Failed to restore local picker preferences:', error);
		}
	});

	function savePreferences(): void {
		if (typeof localStorage === 'undefined' || !$expressionScope) return;
		const value: PickerPreferences = { recentIds, favoriteIds, stickerCollection };
		try {
			localStorage.setItem(PREFS_KEY + $expressionScope, JSON.stringify(value));
		} catch (error) {
			console.warn('[emoji-picker] Failed to save local picker preferences:', error);
		}
	}

	function resolveCollectionOptions(): CollectionOption[] {
		const catalog = stickerCatalog;
		const custom = catalog.filter((emoji) => emoji.isCustom || emoji.source === 'custom').length;
		const ids = new Set(catalog.map((emoji) => emoji.id));
		const kept = (list: string[]) => list.filter((id) => ids.has(id)).length;
		const mine: CollectionOption[] = [
			{ id: 'recent', label: $_('shortcuts.recent'), count: kept(recentIds) },
			{ id: 'favorites', label: $_('emoji_ui.favorites'), count: kept(favoriteIds) },
			{ id: 'community', label: $_('folio.groups.community'), count: custom }
		];
		return [{ id: 'pack', label: packs.length === 1 ? packs[0].title : $_('expressions.packs'), count: bundledStickers.length },
			{ id: 'built-in', label: $_('emoji_ui.starter_pack'), count: Math.max(0, catalog.length - custom - bundledStickers.length) },
			...mine, { id: 'all', label: $_('emoji_picker.filters.all') }];
	}

	function resolveGroupOptions(): EmojiLibraryGroupOption[] {
		if (searching || pickerMode === 'gif') return [];
		if (activeCollection === 'pack' && packs.length > 1) return packs.map(pack => ({ id: pack.id, label: pack.title }));
		if (activeCollection === 'built-in') return getBuiltInStickerGroups(stickerCatalog);
		if (activeCollection === 'community') return getCommunityGroups($emojis, activeMode);
		return [];
	}

	function setMode(mode: 'emoji' | 'sticker' | 'gif') {
		pickerMode = mode;
		editFavorites = false;
		showPlayback = false;
		downloadFailed = false;
		if (window.matchMedia('(pointer: fine)').matches) void tick().then(() => search?.focus({ preventScroll: true }));
		searchQuery = '';
		selectedGroup = 'all';
		emojiGridRef?.resetPagination();
	}

	function setCollection(collection: EmojiLibraryCollection) {
		stickerCollection = collection;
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
		if (editFavorites) return $_('expressions.favorite_help');
		if (searching) {
			const kind = activeMode === 'sticker' ? $_('emoji_tab.kind_stickers') : $_('message_content.emoji_alt');
			return found.length === 1 ? $_('emoji_ui.one_result', { values: { kind } }) : $_('emoji_ui.many_results', { values: { count: found.length.toLocaleString(), kind } });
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

<div class="emoji-picker" role="dialog" tabindex="-1" onkeydown={onKey} aria-label={$_('emoji_ui.label')}>
	<div class="picker-head">
		{#if reactionsOnly}
			<span class="w-t-label">{$_('emoji_picker.tabs.emojis')}</span>
		{:else}
		<div class="picker-tabs" role="tablist" aria-label={$_('emoji_ui.reaction_type')}>
			<button type="button" role="tab" aria-selected={pickerMode === 'emoji'} class="picker-tab" onclick={() => setMode('emoji')}>{$_('emoji_picker.tabs.emojis')}</button>
			<button type="button" role="tab" aria-selected={pickerMode === 'sticker'} class="picker-tab" onclick={() => setMode('sticker')}>{$_('emoji_picker.tabs.stickers')}</button>
			<button type="button" role="tab" aria-selected={pickerMode === 'gif'} class="picker-tab" onclick={() => setMode('gif')}>{$_('emoji_picker.tabs.gifs')}</button>
		</div>
		{/if}
		{#if pickerMode === 'emoji'}
			<button type="button" class="w-ibtn edit-favorites" aria-pressed={editFavorites}
				aria-label={$_('expressions.edit_favorites')} title={$_('expressions.edit_favorites')}
				onclick={() => editFavorites = !editFavorites}><Icon name="star" size={17} /></button>
		{:else if pickerMode === 'sticker'}
			<div class="pack-actions">
				{#if selectedPack}
					{@const pack = selectedPack}
					{@const label = $_('expressions.download', { values: { pack: pack.title } })}
					<button type="button" class="w-ibtn" title={label} aria-label={label} disabled={downloading} onclick={() => savePack(pack)}>
						<Icon name="download" size={17} />
					</button>
				{/if}
				<button type="button" class="w-ibtn" aria-pressed={showPlayback} title={$_('expressions.playback')}
					aria-label={$_('expressions.playback')} onclick={() => showPlayback = !showPlayback}>
					<Icon name="sliders" size={17} />
				</button>
			</div>
		{/if}
		<button type="button" class="w-ibtn w-ibtn--sm" onclick={() => dispatch('close')} aria-label={$_('common.close')} title={$_('common.close')}><Icon name="x" size={16} /></button>
	</div>

	{#if pickerMode === 'gif'}
		<GifPicker on:select={(e) => dispatch('gif', e.detail)} />
	{:else if showPlayback}
		<div class="playback-options">
			<h3>{$_('expressions.playback')}</h3>
			<label>
				<input type="checkbox" checked={$playback.autoplay} onchange={event => setPlayback({ autoplay: event.currentTarget.checked })} />
				{$_('expressions.autoplay')}
			</label>
			<label>
				<input type="checkbox" disabled={!$automaticMotion} checked={$playback.sound} onchange={event => {
					if (event.currentTarget.checked) enableStickerSound();
					setPlayback({ sound: event.currentTarget.checked });
				}} />
				{$_('expressions.sound')}
			</label>
			<label>
				<input type="checkbox" checked={$playback.reduceMotion} onchange={event => setPlayback({ reduceMotion: event.currentTarget.checked })} />
				{$_('expressions.reduce')}
			</label>
			<p class="picker-note">{$_($automaticMotion ? 'expressions.upload_sound_help' : 'expressions.manual')}</p>
			<button type="button" class="w-btn" onclick={() => showPlayback = false}>{$_('login.wizard.step_done')}</button>
		</div>
	{:else}
		<div class="w-field search-box">
			<Icon name="search" size={16} />
			<input
				bind:this={search}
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

		{#if browsing && headings.length}
			<div class="section-jumps" role="group" aria-label={$_('emoji_ui.groups')} bind:this={jumpRow} bind:clientWidth={jumpRoom}
				style:--jump={jumpWidth + 'px'}>
				{#each headings as group (group.id)}
					<button type="button" class="section-jump" title={group.label} aria-label={group.label}
						aria-pressed={group.id === activeSection} data-jump={group.id}
						onclick={event => emojiGridRef?.jump(group.id, event.detail === 0)}>
						{#if group.id === 'recent'}<Icon name="clock" size={17} />
						{:else if group.id === 'favorites'}<Icon name="star" size={17} />
						{:else if group.id === 'community'}<Icon name="users" size={18} />
						{:else}<span aria-hidden="true">{jumps.get(group.id)}</span>{/if}
					</button>
				{/each}
			</div>
		{:else if activeMode === 'sticker' && !searching}
		<div class="compact-collections">
			<select aria-label={$_('emoji_ui.collections')} value={activeCollection}
				onchange={e => setCollection(e.currentTarget.value as EmojiLibraryCollection)}>
				{#each collectionOptions as option (option.id)}
					<option value={option.id}>{option.label}{option.count ? ' · ' + option.count.toLocaleString() : ''}</option>
				{/each}
			</select>
			{#if groupOptions.length > 0}
				<select aria-label={$_('emoji_ui.groups')} value={selectedPack?.id ?? activeGroup}
					onchange={e => setGroup(e.currentTarget.value)}>
					{#if activeCollection !== 'pack'}<option value="all">{$_('emoji_picker.filters.all')}</option>{/if}
					{#each groupOptions as group (group.id)}<option value={group.id}>{group.label}</option>{/each}
				</select>
			{:else}
				<button type="button" class="w-ibtn" aria-label={$_('shortcuts.recent')} aria-pressed={activeCollection === 'recent'}
					onclick={() => setCollection('recent')}><Icon name="clock" size={17} /></button>
				<button type="button" class="w-ibtn" aria-label={$_('emoji_ui.favorites')} aria-pressed={activeCollection === 'favorites'}
					onclick={() => setCollection('favorites')}><Icon name="star" size={17} /></button>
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
					{#if option.count && (option.id === 'pack' || option.id === 'favorites')}<small>{option.count.toLocaleString()}</small>{/if}
				</button>
			{/each}
		</div>

		{#if groupOptions.length > 0}
			<div class="picker-groups" role="group" aria-label={$_('emoji_ui.groups')}>
				{#if activeCollection !== 'pack'}
					<button type="button" class="picker-group" aria-pressed={activeGroup === 'all'} onclick={() => setGroup('all')}>{$_('emoji_picker.filters.all')}</button>
				{/if}
				{#each groupOptions as group (group.id)}
					<button type="button" class="picker-group" aria-pressed={(selectedPack?.id ?? activeGroup) === group.id} onclick={() => setGroup(group.id)}>{group.label}</button>
				{/each}
			</div>
		{/if}

		{/if}

		{#snippet groupTools(id: string)}
			{#if id === 'community' && folders.length > 1}
				<select aria-label={$_('emoji_ui.groups')} value={selectedFolder} onchange={e => folder = e.currentTarget.value}>
					<option value="">{$_('emoji_picker.filters.all')}</option>
					{#each folders as group (group.id)}<option value={group.id}>{group.label}</option>{/each}
				</select>
			{/if}
		{/snippet}
		<EmojiGrid
			groups={headings}
			{groupTools}
			onsection={id => activeSection = id}
			bind:this={emojiGridRef}
			emojis={filteredEmojis}
			stickerMode={pickerMode === 'sticker'}
			{search}
			{favoriteIds}
			{editFavorites}
			{tones}
			emptyTitle={emptyCopy.title}
			emptyHint={emptyCopy.hint}
			on:select={(e) => handleSelect(e.detail.emoji)}
			on:favorite={(e) => toggleFavorite(e.detail.emoji)}
		/>

		{#if downloading || downloadFailed || note}
			<p class="picker-note" role="status">{downloading ? $_('expressions.downloading') : downloadFailed ? $_('expressions.download_failed') : note}</p>
		{/if}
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

	.edit-favorites[aria-pressed='false'] { display: none; }
	.edit-favorites { margin-left: auto; }
	.edit-favorites[aria-pressed='true'] { color: var(--w-sig); background: var(--w-raise); }
	.edit-favorites[aria-pressed='true'] :global(path) { fill: currentColor; }
	.pack-actions { display: flex; margin-left: auto; }
	.pack-actions .w-ibtn[aria-pressed='true'] { background: var(--w-raise); color: var(--w-text); }
	.playback-options { padding: 16px; display: grid; gap: 8px; overflow-y: auto; }
	.playback-options h3 { font: var(--w-t-label); margin: 0; }
	.playback-options label { display: flex; min-height: 44px; align-items: center; gap: 10px; font: var(--w-t-ui); cursor: pointer; }
	.playback-options input { accent-color: var(--w-accent); }
	.playback-options button { justify-self: start; min-height: 44px; }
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

	.section-jumps {
		display: flex;
		flex: none;
		justify-content: space-evenly;
		flex-wrap: wrap;
		padding: 0 6px 6px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.section-jump {
		display: grid;
		place-items: center;
		width: 34px;
		height: 34px;
		border: 0;
		border-radius: var(--radius-sm);
		padding: 0;
		background: none;
		color: var(--w-mute);
		cursor: pointer;
		font-size: 19px;
	}
	.section-jump:is(:hover, [aria-pressed='true']) { background: var(--w-raise); color: var(--w-text); }
	.section-jump[aria-pressed='true'] { box-shadow: inset 0 -2px var(--w-sig); }
	.section-jump:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	select {
		margin-inline-start: auto;
		max-width: 60%;
		min-height: 32px;
		color: var(--w-text);
		background: var(--w-bg);
		border-radius: var(--radius-sm);
		border: var(--w-bw) solid var(--w-line);
		font: var(--w-t-label-sm);
	}
	.compact-collections { display: none; }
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
		padding: 0 7px;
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
			height: min(62dvh, 520px);
			max-height: none;
		}
	}

	@media (pointer: coarse), (max-width: 599px) {
		/* One row. With more groups than fit, a finger moves it. */
		.section-jumps { flex-wrap: nowrap; justify-content: flex-start; overflow-x: auto; scrollbar-width: none; padding-inline: 0; }
		.section-jump { flex: 1 0 var(--jump); height: 44px; }
		.edit-favorites[aria-pressed='false'] { display: inline-grid; place-items: center; }
		.search-box { min-height: 44px; margin: 6px 10px; }
		.search-box .w-ibtn { width: 44px; height: 44px; }
		select { min-height: 44px; }
		.picker-head { padding: 0 2px 0 6px; min-height: 45px; }
		.picker-head .pack-actions { flex: none; }
		.picker-head .w-ibtn { width: 44px; height: 44px; flex: none; }
		.picker-tabs { gap: clamp(4px, calc(12vw - 34px), 12px); min-width: 0; overflow-x: auto; scrollbar-width: none; }
		.picker-tab { flex: none; min-width: 44px; min-height: 44px; }
		.picker-collections, .picker-groups { display: none; }
		.compact-collections {
			display: flex;
			flex: none;
			gap: 4px;
			padding: 0 10px 6px;
			border-bottom: var(--w-bw) solid var(--w-line);
		}
		.compact-collections select { flex: 1; max-width: none; min-width: 0; margin: 0; padding: 0 8px; }
		.compact-collections button { width: 44px; height: 44px; }
		.compact-collections button[aria-pressed='true'] { background: var(--w-raise); color: var(--w-sig); }
	}
	@media (max-height: 420px) {
		.section-jumps { flex-wrap: nowrap; justify-content: flex-start; overflow-x: auto; }
		.section-jump { flex: none; width: 44px; }
	}
	/* A small window of its own. The emojis come first; the groups are further down in the list. */
	@media (max-width: 599px) and (max-height: 359.98px) {
		.section-jumps { display: none; }
		.search-box { min-height: 34px; }
	}
</style>
