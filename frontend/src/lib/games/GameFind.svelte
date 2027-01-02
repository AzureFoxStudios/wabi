<!--
	Type a name, click the game. Your own Steam library answers at once, Steam's store a moment later. The
	last row is the words themselves, for a game that Steam does not have.
-->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { _ } from '$lib/i18n';
	import type { GameClient } from './client';
	import { COVER_INK } from './cover';
	import GameCover from './GameCover.svelte';
	import type { LibraryGame } from './model';
	import { findRows, type FoundGame } from './picks';
	import { playedFor } from './playTime';

	let { client, library = [], taken, store = true, typed = true, label, placeholder, disabled = false, onpick }: {
		client: GameClient;
		/** Most played first. */
		library?: readonly LibraryGame[];
		taken: ReadonlySet<string>;
		/** Look in Steam's store as well. */
		store?: boolean;
		/** Offer the words themselves when no game is called that. */
		typed?: boolean;
		label: string; placeholder: string; disabled?: boolean;
		onpick: (game: FoundGame) => void;
	} = $props();

	const uid = $props.id();
	let words = $state(''), open = $state(false), active = $state(0);
	let found = $state.raw<LibraryGame[]>([]);
	let phase = $state<'idle' | 'looking' | 'ready' | 'failed' | 'off'>('idle');
	let slow = $state(false);
	/** Enter came before the answer: it counts once the answer is here. */
	let entered = false;
	let field = $state<HTMLInputElement | null>(null), list = $state<HTMLUListElement | null>(null);

	/** The words themselves are the last resort: they come when Steam had its say, or takes too long to have it. */
	const alone = $derived(typed && (phase !== 'looking' || slow) && (!store || [...words.trim()].length > 1));
	const rows = $derived(findRows(words, library, found, taken).filter((row) => alone || row.from !== 'typed'));
	const pickable = $derived(rows.filter((row) => !row.taken));

	let timer: ReturnType<typeof setTimeout> | undefined, patience: ReturnType<typeof setTimeout> | undefined, ticket = 0;
	function stop() { clearTimeout(timer); clearTimeout(patience); slow = false; ticket++; }
	onDestroy(stop);

	function look() {
		stop();
		const mine = ticket, asked = words.trim();
		active = 0; entered = false;
		if (!store || [...asked].length < 2) { found = []; phase = 'idle'; return; }
		phase = 'looking';
		patience = setTimeout(() => { slow = true; found = []; }, 1500);
		timer = setTimeout(async () => {
			let answer: { enabled: boolean; games: LibraryGame[]; failed?: boolean } | null = null;
			try { answer = await client.request(`/games/search?q=${encodeURIComponent([...asked].slice(0, 60).join(''))}`); } catch { /* said below */ }
			if (mine !== ticket) return;
			clearTimeout(patience);
			found = (answer?.games ?? []).filter((game) => typeof game?.title === 'string' && /^steam:\d+$/.test(game.key));
			phase = !answer || answer.failed ? 'failed' : answer.enabled ? 'ready' : 'off';
			if (entered) enter(true);
		}, 250);
	}
	function pick(row: FoundGame | undefined) {
		if (!row || row.taken) return;
		words = ''; found = []; phase = 'idle'; open = false; entered = false;
		stop();
		onpick(row);
		field?.focus();
	}
	/** `late`: pressed before the answer came. That never picks the words alone, which were not on offer then. */
	function enter(late = false) {
		const row = pickable[active];
		entered = false;
		// Rows from Steam that are up while it is still looking belong to the words before.
		if (phase === 'looking' && (!row || row.from === 'steam')) { entered = true; return; }
		if (late && row?.from === 'typed') return;
		pick(row);
	}
	function onkeydown(event: KeyboardEvent) {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			open = true;
			if (pickable.length) active = (active + (event.key === 'ArrowDown' ? 1 : -1) + pickable.length) % pickable.length;
		} else if (event.key === 'Enter') {
			event.preventDefault();
			if (words.trim()) { open = true; enter(); }
		} else if (event.key === 'Escape' && (open || words)) {
			event.preventDefault();
			event.stopPropagation();
			words = ''; found = []; phase = 'idle'; open = false;
			stop();
		}
	}
	$effect(() => { if (open && rows.length) list?.scrollIntoView({ block: 'nearest' }); });
	const about = (row: FoundGame): string =>
		row.taken ? $_('gfind.taken')
		: row.from === 'typed' ? $_('gfind.typed_hint')
		: row.from === 'library' ? [$_('gfind.yours'), playedFor(row.minutes, $_)].filter(Boolean).join(' · ')
		: $_('gfind.on_steam');
</script>

<div class="gfind" role="group" aria-label={label} style={COVER_INK} onfocusout={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) open = false; }}>
	<label class="w-field gfind__field">
		<Icon name="search" size={16} />
		<input
			bind:this={field}
			bind:value={words}
			type="text"
			role="combobox"
			aria-label={label}
			aria-expanded={open && rows.length > 0}
			aria-controls="{uid}-list"
			aria-autocomplete="list"
			aria-activedescendant={open && pickable.length ? `${uid}-${active}` : undefined}
			{placeholder}
			{disabled}
			maxlength="120"
			autocomplete="off"
			spellcheck="false"
			oninput={() => { open = true; look(); }}
			onfocus={() => (open = true)}
			onclick={() => (open = true)}
			{onkeydown}
		/>
	</label>
	{#if open && words.trim() && (rows.length || phase !== 'idle' || !store)}
		<ul class="gfind__list w-pop" id="{uid}-list" role="listbox" aria-label={label} bind:this={list}>
			{#each rows as row (row.key || 'typed')}
				{@const at = pickable.indexOf(row)}
				<!-- svelte-ignore a11y_click_events_have_key_events (the search field above has the keys) -->
				<li
					id={at < 0 ? undefined : `${uid}-${at}`}
					role="option"
					class="gfind__row"
					aria-selected={at >= 0 && at === active}
					aria-disabled={row.taken}
					onmousedown={(event) => event.preventDefault()}
					onmouseenter={() => { if (at >= 0) active = at; }}
					onclick={() => pick(row)}
				>
					<span class="gfind__cover">{#if row.key}<GameCover key={row.key} title={row.title} />{:else}<Icon name="plus" size={18} />{/if}</span>
					<span class="gfind__words"><strong>{row.from === 'typed' ? $_('gfind.typed', { values: { title: row.title } }) : row.title}</strong><small>{about(row)}</small></span>
					{#if row.taken}<Icon name="check" size={16} />{/if}
				</li>
			{/each}
			{#if !rows.length && phase !== 'looking'}<li class="gfind__note" role="presentation">{$_('gfind.none')}</li>{/if}
			{#if phase === 'looking'}<li class="gfind__note" role="presentation">{$_('gfind.looking')}</li>
			{:else if phase === 'failed'}<li class="gfind__note" role="presentation">{$_('gfind.failed')}</li>
			{:else if phase === 'off'}<li class="gfind__note" role="presentation">{$_('gfind.off')}</li>{/if}
		</ul>
	{/if}
</div>

<style>
	.gfind {
		position: relative;
		min-width: 0;
	}
	.gfind__field {
		width: 100%;
	}
	.gfind__list {
		position: absolute;
		z-index: 6;
		inset: calc(100% + 4px) 0 auto;
		max-width: none;
		max-height: min(340px, 50dvh);
		margin: 0;
		padding: 4px;
		overflow-y: auto;
		list-style: none;
	}
	.gfind__row {
		display: flex;
		align-items: center;
		gap: 12px;
		min-height: 60px;
		padding: 4px 10px 4px 6px;
		border-radius: calc(8px * var(--w-rs, 1));
		color: var(--w-text);
		cursor: pointer;
	}
	.gfind__row[aria-selected='true'] {
		background: var(--w-raise);
	}
	.gfind__row[aria-disabled='true'] {
		color: var(--w-mute);
		cursor: default;
	}
	.gfind__cover {
		position: relative;
		display: grid;
		flex: none;
		place-items: center;
		width: 36px;
		height: 52px;
		overflow: hidden;
		border-radius: calc(5px * var(--w-rs, 1));
		background: var(--w-raise);
		color: var(--w-mute);
	}
	.gfind__words {
		display: grid;
		flex: 1;
		gap: 2px;
		min-width: 0;
	}
	.gfind__words strong {
		overflow: hidden;
		font: var(--w-t-label);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.gfind__words small,
	.gfind__note {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.gfind__note {
		padding: 8px 10px;
	}
</style>
