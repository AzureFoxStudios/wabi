<!--
	The games somebody put on their profile, in their order. Everything here was picked by hand; the shelf
	knows no play time, no "playing now" and no last visit, and it tells nobody who looked. The covers come
	from this server.
	"You both have" is worked out in this browser from your own board and stays here.
-->
<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { ownGameClient } from '$lib/games/client';
	import { COVER_INK } from '$lib/games/cover';
	import GameCover from '$lib/games/GameCover.svelte';
	import { board, selections, steamStoreUrl, type GamePublicBoard, type GameSelection } from '$lib/games/model';
	import { gamesDialog } from '$lib/games/navigation';
	import { gamesInCommon, onProfile } from '$lib/games/shelf';
	import { _ } from '$lib/i18n';
	import { thing, type Thing } from '$lib/context-menu/thing';

	let { userId, own, room, title = '', draft = null, onask, onempty, onedit }: {
		userId: number; own: boolean;
		/** How many covers fit before "Show all". */
		room: number;
		title?: string;
		/** What it would show after saving, while its owner looks at the page they are editing. */
		draft?: readonly GameSelection[] | null;
		onask?: (game: string) => void;
		/** Tells the page that there is nothing to show, so it can leave the block out. */
		onempty?: (empty: boolean) => void;
		/** Opens the page for editing, at the games. */
		onedit?: () => void;
	} = $props();

	let loaded = $state<GameSelection[]>([]), common = $state<ReadonlySet<string>>(new Set());
	let steam = $state<string | null>(null), hidden = $state(0);
	let phase = $state<'loading' | 'ready' | 'failed'>('loading');
	let all = $state(false), picked = $state('');
	let real = $state<Record<string, boolean>>({});
	const games = $derived(draft ?? loaded);
	const shown = $derived(all ? games : games.slice(0, room));

	const client = ownGameClient();

	const gameThing = (game: GameSelection): Thing => ({
		kind: 'game',
		title: game.title,
		actions: () => ({
			open: () => { picked = game.key; },
			own: [
				...(steamStoreUrl(game.key) ? [{ id: 'steam', label: $_('games_ws.view_on_steam'), icon: 'externalLink' as const, onSelect: () => void window.open(steamStoreUrl(game.key)!, '_blank', 'noopener') }] : []),
				...(!own && game.invitations && onask ? [{ id: 'ask', label: $_('ppage.ask_to_play'), icon: 'gamepad' as const, onSelect: () => onask(game.title) }] : [])
			]
		})
	});

	async function load() {
		phase = 'loading';
		try {
			if (own) {
				const mine = board(await client.request('/games/me'));
				loaded = onProfile(mine.entries);
				hidden = mine.entries.length - loaded.length;
			} else {
				const theirs = await client.request<GamePublicBoard>(`/games/profile/${userId}`);
				const entries = selections(theirs.entries);
				steam = typeof theirs.steamProfileUrl === 'string' && /^https:\/\/steamcommunity\.com\/profiles\/\d{17}\/$/.test(theirs.steamProfileUrl) ? theirs.steamProfileUrl : null;
				// Without a board of your own there is nothing in common, and their games show all the same.
				const mine = entries.length ? await client.request('/games/me').then(board, () => null) : null;
				common = gamesInCommon(entries, mine?.entries ?? []);
				loaded = onProfile(entries);
			}
			phase = 'ready';
			onempty?.(!loaded.length && !steam);
		} catch {
			if (client.active()) phase = 'failed';
		}
	}
	onMount(() => {
		if (draft) phase = 'ready'; else void load();
		// Coming back from the game board, the shelf shows what was changed there.
		let open = false;
		const stop = gamesDialog.subscribe((request) => {
			if (open && !request && own && !draft) untrack(() => void load());
			open = Boolean(request);
		});
		return () => { stop(); client.dispose(); };
	});
</script>

<div class="pp-head">
	<h4>{title || $_('ppage.type_games')}</h4>
	{#if common.size}<span class="pp-both"><Icon name="gamepad" size={14} />{$_('ppage.games_both', { values: { count: common.size } })}</span>{/if}
	{#if steam}<a class="pp-head__link" href={steam} target="_blank" rel="noopener noreferrer">{$_('ppage.steam_profile')}<Icon name="arrowUpRight" size={14} /></a>{/if}
	{#if own && onedit}<button type="button" class="w-btn w-btn--sm w-btn--quiet pp-head__link" onclick={onedit}>{$_('ppage.games_edit')}</button>{/if}
</div>

{#if phase === 'loading'}
	<div class="pp-shelf" aria-busy="true">{#each { length: Math.min(room, 4) } as _, i (i)}<span class="pp-cover pp-cover--wait"></span>{/each}</div>
{:else if phase === 'failed'}
	<p class="pp-quiet">{$_('ppage.games_failed')} <button type="button" class="pp-link" onclick={load}>{$_('ppage.retry')}</button></p>
{:else if !games.length}
	<p class="pp-quiet">{own ? $_('ppage.games_none_own') : $_('ppage.games_none')}</p>
{:else}
	<ul class="pp-shelf" style={COVER_INK}>
		{#each shown as game (game.key)}
			<li use:thing={gameThing(game)}>
				<button type="button" class="pp-cover" class:pp-cover--art={real[game.key]} aria-expanded={picked === game.key} onclick={() => (picked = picked === game.key ? '' : game.key)}>
					<GameCover key={game.key} title={game.title} bind:real={() => real[game.key] ?? false, (up) => (real[game.key] = up)} />
					<span class="pp-cover__title">{game.title}</span>
					<span class="pp-cover__marks">
						{#if game.favorite}<Icon name="star" size={14} label={$_('games_ws.favorite')} />{/if}
						{#if common.has(game.key)}<Icon name="check" size={14} label={$_('ppage.game_both')} />{/if}
						{#if game.invitations}<span class="pp-cover__open">{$_('ppage.game_open')}</span>{/if}
					</span>
				</button>
			</li>
			<!-- Under the row its cover is in; the grid lets the next covers close the gap (profile-page.css). -->
			{#if picked === game.key}
				<li class="pp-game">
					<p class="pp-game__name">{game.title}{#if game.platform}<span>{' · '}{game.platform}</span>{/if}</p>
					{#if game.note}<p>{game.note}</p>{/if}
					{#if game.tags.length}<p class="pp-quiet">{game.tags.join(' · ')}</p>{/if}
					<div class="pp-game__acts">
						{#if !own && game.invitations && onask}
							<button type="button" class="w-btn w-btn--sm w-btn--primary" onclick={() => onask(game.title)}><Icon name="gamepad" size={14} />{$_('ppage.ask_to_play')}</button>
						{/if}
						{#if steamStoreUrl(game.key)}<a class="w-btn w-btn--sm w-btn--quiet" href={steamStoreUrl(game.key)} target="_blank" rel="noopener noreferrer">{$_('games_ws.view_on_steam')}</a>{/if}
					</div>
				</li>
			{/if}
		{/each}
	</ul>
	{#if games.length > room}<button type="button" class="pp-link" onclick={() => (all = !all)}>{all ? $_('ppage.show_less') : $_('ppage.show_all', { values: { count: games.length } })}</button>{/if}
{/if}
{#if own && !draft && phase === 'ready'}<p class="pp-quiet">{hidden ? $_('ppage.games_private_count', { values: { count: hidden } }) : ''} {$_('ppage.games_promise')}</p>{/if}
