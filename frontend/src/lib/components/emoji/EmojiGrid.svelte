<script lang="ts">
	import { createEventDispatcher, tick, type Snippet } from 'svelte';
	import { _ } from '$lib/i18n';
	import type { Emoji } from '$lib/socket-types';
	import { consumeKey } from '$lib/suggestions/navigation';
	import { gridKey, gridSections, gridRow, verticalCell, visibleGrid, type GridGroup } from '$lib/suggestions/grid';
	import { bundledSticker } from '$lib/stickers/catalog';
	import EmptyState from '../ui/EmptyState.svelte';
	import Icon from '../ui/Icon.svelte';
	import { thing, type Thing } from '$lib/context-menu/thing';
	import EmojiPicture from './EmojiPicture.svelte';

	interface Props {
		emojis: Emoji[];
		groups?: GridGroup[];
		groupTools?: Snippet<[string]>;
		onsection?: (id: string) => void;
		stickerMode?: boolean;
		favoriteIds?: string[];
		editFavorites?: boolean;
		/** Skin tones wait behind their sign: which signs have some, whose stand open right now, and which ones those are. */
		tones?: { behind: (emoji: Emoji) => boolean; open: string; shown: ReadonlySet<string>; toggle: (emoji: Emoji) => void };
		emptyTitle?: string;
		emptyHint?: string;
		search?: HTMLInputElement;
	}
	let { emojis, groups = [], groupTools, onsection, stickerMode = false, favoriteIds = [], editFavorites = false, tones, emptyTitle = '', emptyHint = '', search }: Props = $props();
	const dispatch = createEventDispatcher<{ select: { emoji: Emoji }; favorite: { emoji: Emoji } }>();
	const id = $props.id();
	let grid: HTMLDivElement;
	let width = $state(0);
	let height = $state(0);
	let scroll = $state(0);
	let selected = $state(-1);
	let hovered = $state(-1);
	let focused = $state(-1);
	const gap = $derived(stickerMode ? 4 : 2);
	const pitch = $derived(stickerMode ? 146 : 50);
	const columns = $derived(Math.max(1, Math.floor((width - 20 + gap) / ((stickerMode ? 104 : 48) + gap))));
	const sections = $derived(gridSections(groups, emojis.length, columns));
	const windowed = $derived(visibleGrid(sections, columns, pitch, scroll, height));
	const visible = $derived(windowed.entries);
	const inWindow = $derived(visible.some(cell => !cell.header && cell.at === selected));
	const tabIndex = $derived(inWindow ? selected : visible.find(cell => !cell.header)?.at);
	const activeSection = $derived(sections.find(s => scroll < s.bottom * pitch - 1)?.id ?? '');
	$effect(() => { if (activeSection) onsection?.(activeSection); });

	function focusCell(index: number) {
		void tick().then(() => grid?.querySelector<HTMLButtonElement>('[data-index="' + index + '"]')?.focus({ preventScroll: true }));
	}
	export function jump(id: string, keyboard = false) {
		const section = sections.find(s => s.id === id);
		if (!section || !grid) return;
		selected = section.first;
		grid.scrollTop = section.top * pitch;
		scroll = grid.scrollTop;
		if (keyboard) focusCell(selected);
	}

	const emoteThing = (emoji: Emoji, name: string, at: number, section: string): Thing => ({
		kind: 'emote',
		title: name,
		actions: () => ({
			open: { label: $_(stickerMode ? 'thing_menu.send' : 'thing_menu.use'), icon: stickerMode ? 'send' : 'smile', run: () => choose(at) },
			own: [{ id: 'favorite', label: $_(stars.has(emoji.id) ? 'emoji_ui.unfavorite' : 'emoji_ui.favorite'), icon: 'star', onSelect: () => void favorite(emoji, section) }]
		})
	});

	const stars = $derived(new Set(favoriteIds));

	// Creating or removing the favorites section must not move the emoji
	// currently under the pointer to a different row.
	async function favorite(emoji: Emoji, id: string) {
		const top = sections.find(section => section.id === id)?.top;
		const start = scroll;
		dispatch('favorite', { emoji });
		if (!id || id === 'favorites' || top === undefined) return;
		await tick();
		const next = sections.find(section => section.id === id)?.top;
		if (grid && next !== undefined && next !== top) {
			grid.scrollTop = start + (next - top) * pitch;
			scroll = grid.scrollTop;
		}
	}

	/** Tones come and go right behind their sign: the chosen emoji and the focus go along with what they stand on. */
	async function toggleTones(emoji: Emoji) {
		if (!tones) return;
		const chosen = emojis[selected], inGrid = grid.contains(document.activeElement);
		const row = gridRow(sections, emojis.indexOf(emoji), columns), start = scroll;
		tones.toggle(emoji);
		await tick();
		const at = emojis.indexOf(emoji);
		selected = chosen ? emojis.indexOf(chosen) : -1;
		if (chosen && selected < 0) selected = at; // it was one of the tones
		// Tones of an earlier sign that close would pull this one away from the finger.
		const moved = gridRow(sections, at, columns) - row;
		if (moved) {
			grid.scrollTop = start + moved * pitch;
			scroll = grid.scrollTop;
			await tick();
		}
		if (inGrid) grid.querySelector<HTMLButtonElement>('[data-tones="' + at + '"]')?.focus({ preventScroll: true });
	}
	export function closeTones() {
		const emoji = emojis.find((one) => one.id === tones?.open);
		if (emoji) void toggleTones(emoji);
	}

	function choose(index: number) {
		const emoji = emojis[index];
		if (!emoji) return;
		if (editFavorites) {
			const group = sections.find(section => index >= section.first && index < section.first + section.count);
			void favorite(emoji, group?.id ?? '');
		} else dispatch('select', { emoji });
	}

	export function resetPagination() {
		hovered = focused = selected = -1;
		scroll = 0;
		if (grid) grid.scrollTop = 0;
	}

	export function handleKey(event: KeyboardEvent, cell = -1) {
		const editing = event.target === search;
		const current = editing ? selected : cell;
		const action = gridKey(event, emojis.length, current, columns, editing);
		if (action === 'close') return;
		if (editing && search?.value.trim() && current < 0 && event.key === 'Enter' &&
			!event.isComposing && !event.defaultPrevented && !event.shiftKey && !event.ctrlKey && !event.metaKey &&
			!event.altKey && event.keyCode !== 229 && emojis.length) {
			consumeKey(event);
			choose(0);
		} else if (action === 'accept' && emojis[current]) {
			consumeKey(event);
			choose(current);
		} else if (action && typeof action === 'object') {
			consumeKey(event);
			selected = groups.length && (event.key === 'ArrowUp' || event.key === 'ArrowDown')
				? verticalCell(sections, current, columns, event.key === 'ArrowUp' ? -1 : 1)
				: action.move;
			const top = gridRow(sections, selected, columns) * pitch;
			if (top < grid.scrollTop) grid.scrollTop = top;
			if (top + pitch + 16 > grid.scrollTop + height) grid.scrollTop = top + pitch + 16 - height;
			scroll = grid.scrollTop;
			if (!editing) focusCell(selected);
		}
	}

	$effect(() => {
		const field = search;
		if (!field) return;
		field.setAttribute('aria-controls', id);
		if (inWindow) field.setAttribute('aria-activedescendant', id + '-' + selected);
		else field.removeAttribute('aria-activedescendant');
		return () => {
			field.removeAttribute('aria-controls');
			field.removeAttribute('aria-activedescendant');
		};
	});
</script>

<div {id} class="emoji-grid" class:sticker-grid={stickerMode} bind:this={grid} bind:clientWidth={width} bind:clientHeight={height}
	onscroll={() => { scroll = grid.scrollTop; }}
	style:grid-template-columns={'repeat(' + columns + ', minmax(0, 1fr))'} style:gap={gap + 'px'}>
	{#if windowed.before}<div class="spacer" style:height={windowed.before - gap + 'px'}></div>{/if}
	{#each visible as cell (cell.key)}
		{@const at = cell.at}
		{#if cell.header}
			<div class="group-heading" data-section={cell.section.id} style:height={pitch - gap + 'px'}>
				<h3>{cell.section.label}</h3>
				{@render groupTools?.(cell.section.id)}
			</div>
		{:else}
		{@const emoji = emojis[at]}
		{@const name = emoji.displayName?.trim() || emoji.name.replace(/[_-]+/g, ' ')}
		{@const starred = stars.has(emoji.id)}
		{@const sound = stickerMode && bundledSticker(emoji.name, emoji.url)?.track}
		{@const isTone = tones?.shown.has(emoji.id)}
		<div class="emoji-cell" use:thing={editFavorites ? null : emoteThing(emoji, name, at, cell.section.id)} class:tone={isTone} style:height={pitch - gap + 'px'}>
			<button type="button" class="emoji-btn" class:active={selected === at} data-index={at} id={id + '-' + at}
				tabindex={at === tabIndex ? 0 : -1}
				onclick={() => choose(at)} onkeydown={event => handleKey(event, at)}
				onpointerenter={event => { if (stickerMode && event.pointerType === 'mouse') hovered = at; }}
				onpointerleave={() => hovered = -1}
				onfocus={() => { if (stickerMode) focused = at; }} onblur={() => focused = -1}
				aria-pressed={editFavorites ? starred : undefined}
				title={name + (emoji.artist ? ' · ' + emoji.artist : '')}
				aria-label={$_(editFavorites ? 'emoji_ui.favorite_toggle' : stickerMode ? 'emoji_ui.send_sticker' : 'emoji_ui.use_emoji', { values: { name } })}>
				<EmojiPicture {emoji} previewing={stickerMode && (hovered >= 0 ? hovered : focused) === at} />
				{#if editFavorites || (starred && !stickerMode)}
					<span class="mark" class:starred class:editing={editFavorites}><Icon name="star" size={12} /></span>
				{/if}
				{#if stickerMode}
					<span class="name">{name}</span>
					{#if sound}<span class="sound"><Icon name="speaker" size={13} /></span>{/if}
				{/if}
			</button>
			{#if !editFavorites}
			<button type="button" class="favorite-btn" aria-pressed={starred}
				tabindex={at === tabIndex ? 0 : -1}
				onclick={event => { event.stopPropagation(); void favorite(emoji, cell.section.id); }}
				aria-label={$_('emoji_ui.favorite_toggle', { values: { name } })}
				title={$_(starred ? 'emoji_ui.unfavorite' : 'emoji_ui.favorite')}>
				<Icon name="star" size={stickerMode ? 15 : 12} />
			</button>
			{/if}
			{#if tones && !editFavorites && !isTone && tones.behind(emoji)}
			<button type="button" class="tones-btn" aria-expanded={emoji.id === tones.open} data-tones={at}
				tabindex={at === tabIndex ? 0 : -1}
				onclick={event => { event.stopPropagation(); void toggleTones(emoji); }}
				onkeydown={event => { if (/^(?:Arrow|Page|Home|End)/.test(event.key)) handleKey(event, at); }}
				aria-label={$_('emoji_ui.skin_tones_of', { values: { name } })}
				title={$_('emoji_ui.skin_tones')}>
				<Icon name="chevRight" size={12} />
			</button>
			{/if}
		</div>
		{/if}
	{:else}
		<div class="emoji-empty"><EmptyState icon="smile" as="p" title={emptyTitle} text={emptyHint} /></div>
	{/each}
	{#if windowed.after}<div class="spacer" style:height={windowed.after - gap + 'px'}></div>{/if}
</div>

<style>
	.emoji-grid {
		flex: 1;
		min-width: 0;
		min-height: 0;
		display: grid;
		align-content: start;
		box-sizing: border-box;
		padding: 8px 10px 12px;
		overflow: hidden auto;
		overflow-anchor: none;
		overscroll-behavior: contain;
	}
	.spacer, .group-heading { grid-column: 1 / -1; }
	h3 { margin: 0; font: inherit; }
	.group-heading {
		margin: 0;
		padding: 0 6px;
		display: flex;
		align-items: center;
		color: var(--w-mute);
		font: var(--w-t-label);
	}
	.emoji-cell { position: relative; min-width: 0; }
	.emoji-btn {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		width: 100%;
		height: 100%;
		padding: 0;
		border: 0;
		border-radius: var(--radius-md);
		background: none;
		color: var(--w-mute);
		font: var(--w-t-caption);
		cursor: pointer;
	}
	.emoji-btn:is(:hover, .active) { background: var(--w-raise); color: var(--w-text); }
	button:focus-visible, .emoji-btn.active { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.sticker-grid .emoji-btn { --picture-size: 98px; padding: 4px; gap: 7px; }
	.name { width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; text-align: center; }
	.sound { position: absolute; top: 3px; left: 3px; color: var(--w-mute); }
	.favorite-btn {
		position: absolute;
		top: 0;
		right: 0;
		display: grid;
		place-items: center;
		width: 20px;
		height: 20px;
		padding: 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--w-mute);
		opacity: 0;
		cursor: pointer;
	}
	.sticker-grid .favorite-btn { width: 26px; height: 26px; }
	.emoji-cell:is(:hover, :focus-within) .favorite-btn, .favorite-btn[aria-pressed='true'] { opacity: 1; }
	.favorite-btn:hover { color: var(--w-text); background: var(--w-raise); }
	.favorite-btn[aria-pressed='true'] { color: var(--w-sig); }
	.favorite-btn[aria-pressed='true'] :global(path) { fill: currentColor; }
	.tones-btn {
		position: absolute;
		right: 0;
		bottom: 0;
		display: grid;
		place-items: center;
		width: 20px;
		height: 20px;
		padding: 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--w-mute);
		cursor: pointer;
	}
	.tones-btn:hover, .tones-btn[aria-expanded='true'] { color: var(--w-text); background: var(--w-raise); }
	.tones-btn[aria-expanded='true'] :global(svg) { transform: rotate(180deg); }
	.emoji-cell.tone { border-radius: var(--radius-md); background: color-mix(in srgb, var(--w-raise) 55%, transparent); }
	.emoji-empty { grid-column: 1 / -1; padding: 18px 8px; }
	.mark { position: absolute; top: 2px; right: 2px; display: none; }
	.mark.editing { display: block; }
	.mark.starred { color: var(--w-sig); }
	.mark.starred :global(path) { fill: currentColor; }
	@media (pointer: coarse), (max-width: 599px) {
		.mark { display: block; }
		/* Below and beside the middle of the 48 px cell: a tap there takes the emoji. */
		.tones-btn { width: 22px; height: 22px; place-items: end; padding: 3px; }
		.emoji-grid:not(.sticker-grid) .favorite-btn { display: none; }
		.favorite-btn { opacity: 1; }
		.sticker-grid .favorite-btn { width: 44px; height: 44px; place-items: start end; padding: 6px; }
	}
</style>
