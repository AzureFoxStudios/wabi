<!--
	Picking the games of a profile, right on the page that is being edited. Nothing is published before the
	page is saved. What you play most is only shown to you, as a suggestion.
-->
<script lang="ts">
	import { onMount, tick } from 'svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Switch from '$lib/components/ui/Switch.svelte';
	import type { GameClient } from '$lib/games/client';
	import { COVER_INK } from '$lib/games/cover';
	import GameCover from '$lib/games/GameCover.svelte';
	import GameFind from '$lib/games/GameFind.svelte';
	import GameStrip from '$lib/games/GameStrip.svelte';
	import { newLocalGameKey } from '$lib/games/localGameKey';
	import { sharedSelection, type LibraryGame } from '$lib/games/model';
	import { boardWith, MAX_GAMES, type PicksDraft } from '$lib/games/picks';
	import { plainTitle } from '$lib/games/shelf';
	import { steamLibrary } from '$lib/games/steamLibrary.svelte';
	import { _ } from '$lib/i18n';
	import SteamDoor from './SteamDoor.svelte';

	let { draft = $bindable(), client }: { draft: PicksDraft; client: GameClient } = $props();

	let picked = $state(''), full = $state(false), more = $state(false);
	let real = $state<Record<string, boolean>>({});
	/** Typed in by hand, and Steam has a game of exactly that name. */
	let better = $state<Record<string, LibraryGame>>({});

	const taken = $derived(new Set(draft.picks.map((game) => game.key)));
	const titles = $derived(new Set(draft.picks.map((game) => plainTitle(game.title))));
	const suggested = $derived(steamLibrary.most.filter((game) => !taken.has(game.key) && !titles.has(plainTitle(game.title))));
	const hidden = $derived(boardWith(draft).length - draft.picks.length);

	onMount(() => { if (steamLibrary.can?.search) void lookForBetter(); });
	async function lookForBetter() {
		for (const game of draft.picks.filter((one) => one.key.startsWith('local:')).slice(0, 6)) {
			try {
				const { games } = await client.request<{ games: LibraryGame[] }>(`/games/search?q=${encodeURIComponent([...game.title].slice(0, 60).join(''))}`);
				const same = games.find((one) => plainTitle(one.title) === plainTitle(game.title));
				if (same && !taken.has(same.key)) better[game.key] = same;
			} catch { return; }
		}
	}

	function add(game: LibraryGame) {
		full = false;
		if (taken.has(game.key)) return;
		// It may be on the board already, for yourself only: then its note comes along.
		const known = draft.base.entries.find((one) => one.key === game.key);
		const next = known ? { ...$state.snapshot(known), visibility: 'server' as const } : sharedSelection({ key: game.key || newLocalGameKey(), title: game.title });
		if (boardWith({ ...draft, picks: [...draft.picks, next] }).length > MAX_GAMES) { full = true; return; }
		draft.picks.push(next);
	}
	function remove(index: number) {
		full = false;
		if (picked === draft.picks[index].key) picked = '';
		draft.picks.splice(index, 1);
	}
	async function move(index: number, step: -1 | 1, key: HTMLElement) {
		const [game] = draft.picks.splice(index, 1);
		draft.picks.splice(index + step, 0, game);
		await tick();
		key.focus();
	}
	function swap(index: number, game: LibraryGame) {
		const old = draft.picks[index].key;
		draft.replaced.push(old);
		draft.picks[index] = { ...draft.picks[index], key: game.key, title: game.title };
		if (picked === old) picked = game.key;
		delete better[old];
	}
</script>

{#if draft.picks.length}
	<ul class="pp-shelf" style={COVER_INK}>
		{#each draft.picks as game, i (game.key)}
			<li class="pp-pick">
				<button type="button" class="pp-cover" class:pp-cover--art={real[game.key]} aria-expanded={picked === game.key} onclick={() => (picked = picked === game.key ? '' : game.key)}>
					<GameCover key={game.key} title={game.title} bind:real={() => real[game.key] ?? false, (up) => (real[game.key] = up)} />
					<span class="pp-cover__title">{game.title}</span>
				</button>
				<button type="button" class="pp-pick__off" aria-label={$_('gpick.remove', { values: { title: game.title } })} title={$_('gpick.remove', { values: { title: game.title } })} onclick={() => remove(i)}><Icon name="x" size={14} /></button>
			</li>
			{#if picked === game.key}
				<li class="pp-game">
					<div class="pp-pick__head">
						<p class="pp-game__name">{game.title}</p>
						<button type="button" class="w-ibtn w-ibtn--sm" disabled={i === 0} aria-label={$_('gpick.earlier')} title={$_('gpick.earlier')} onclick={(event) => move(i, -1, event.currentTarget)}><Icon name="arrowLeft" size={16} /></button>
						<button type="button" class="w-ibtn w-ibtn--sm" disabled={i === draft.picks.length - 1} aria-label={$_('gpick.later')} title={$_('gpick.later')} onclick={(event) => move(i, 1, event.currentTarget)}><Icon name="arrowRight" size={16} /></button>
					</div>
					<div class="pp-pair">
						<label class="pp-field"><span>{$_('gpick.note')}</span><input class="w-field" type="text" maxlength="300" bind:value={game.note} placeholder={$_('gpick.note_hint')} /></label>
						<label class="pp-field"><span>{$_('gpick.platform')}</span><input class="w-field" type="text" maxlength="40" bind:value={game.platform} placeholder={$_('gpick.platform_hint')} /></label>
					</div>
					<label class="pp-pick__join"><Switch checked={game.invitations} label={$_('gpick.join')} onchange={(on) => (game.invitations = on)} /><span>{$_('gpick.join')}<small>{$_('gpick.join_hint')}</small></span></label>
				</li>
			{/if}
		{/each}
	</ul>
{/if}

{#each draft.picks as game, i (game.key)}
	{#if better[game.key]}
		<p class="pp-pick__better"><span>{$_('gpick.better', { values: { title: game.title } })}</span><button type="button" class="w-btn w-btn--sm" onclick={() => swap(i, better[game.key])}>{$_('gpick.better_use')}</button></p>
	{/if}
{/each}

<GameFind {client} library={steamLibrary.games} {taken} store={steamLibrary.can?.search === true} label={$_('gpick.find')} placeholder={$_(steamLibrary.can?.search ? 'gpick.find_hint' : 'gpick.type_hint')} onpick={add} />
{#if full}<p class="w-field-error" role="alert"><Icon name="alert" size={14} />{$_('gpick.full', { values: { count: MAX_GAMES } })}</p>{/if}

{#if suggested.length}
	<div class="pp-pick__most">
		<h5>{$_('gpick.most')}</h5>
		<GameStrip games={suggested.slice(0, more ? 48 : 12)} label={$_('gpick.most')} add onpick={add} />
		<p class="pp-quiet">{$_('gpick.most_private')}{#if suggested.length > 12}{' '}<button type="button" class="pp-link" onclick={() => (more = !more)}>{$_(more ? 'ppage.show_less' : 'gpick.more')}</button>{/if}</p>
	</div>
{:else}
	<SteamDoor linked={Boolean(draft.base.steamId)} text={$_('gpick.link')} />
{/if}
{#if hidden}<p class="pp-quiet">{$_('gpick.hidden', { values: { count: hidden } })}</p>{/if}
