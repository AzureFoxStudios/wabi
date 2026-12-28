<!--
	The games somebody put on their profile. Everything here was marked "server members" on their game board
	by hand; the shelf knows no playtime, no "playing now" and no last visit, and it tells nobody who looked.
	"You both have" is worked out in this browser from your own board and stays here.
-->
<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { get } from 'svelte/store';
	import { authSessionGeneration, getAuthToken } from '$lib/authSession';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { createGameClient } from '$lib/games/client';
	import { COVER_INK, gameCover } from '$lib/games/cover';
	import { board, selections, steamStoreUrl, type GamePublicBoard, type GameSelection } from '$lib/games/model';
	import { gamesDialog, openGames } from '$lib/games/navigation';
	import { gamesInCommon, shelfOrder } from '$lib/games/shelf';
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/presenceIdentity';
	import { getServerUrl } from '$lib/serverUrl';

	let { userId, own, room, title = '', onask, onempty }: {
		userId: number; own: boolean;
		/** How many covers fit before "Show all". */
		room: number;
		title?: string;
		onask?: (game: string) => void;
		/** Tells the page that there is nothing to show, so it can leave the block out. */
		onempty?: (empty: boolean) => void;
	} = $props();

	let games = $state<GameSelection[]>([]), common = $state<ReadonlySet<string>>(new Set());
	let steam = $state<string | null>(null), hidden = $state(0);
	let phase = $state<'loading' | 'ready' | 'failed'>('loading');
	let all = $state(false), picked = $state('');
	const shown = $derived(all ? games : games.slice(0, room));

	const client = createGameClient(() => ({
		server: getServerUrl(), userId: String(get(currentUser)?.dbUserId || ''),
		generation: authSessionGeneration(getServerUrl()), token: getAuthToken(getServerUrl())
	}));

	async function load() {
		phase = 'loading';
		try {
			if (own) {
				const mine = board(await client.request('/games/me'));
				games = shelfOrder(mine.entries, new Set());
				hidden = mine.entries.length - games.length;
			} else {
				const theirs = await client.request<GamePublicBoard>(`/games/profile/${userId}`);
				const entries = selections(theirs.entries);
				steam = typeof theirs.steamProfileUrl === 'string' && /^https:\/\/steamcommunity\.com\/profiles\/\d{17}\/$/.test(theirs.steamProfileUrl) ? theirs.steamProfileUrl : null;
				// Without a board of your own there is nothing in common, and their games show all the same.
				const mine = entries.length ? await client.request('/games/me').then(board, () => null) : null;
				common = gamesInCommon(entries, mine?.entries ?? []);
				games = shelfOrder(entries, common);
			}
			phase = 'ready';
			onempty?.(!games.length && !steam);
		} catch {
			if (client.active()) phase = 'failed';
		}
	}
	onMount(() => {
		void load();
		// Coming back from the game board, the shelf shows what was changed there.
		let open = false;
		const stop = gamesDialog.subscribe((request) => {
			if (open && !request && own) untrack(() => void load());
			open = Boolean(request);
		});
		return () => { stop(); client.dispose(); };
	});
</script>

<div class="pp-head">
	<h4>{title || $_('ppage.type_games')}</h4>
	{#if common.size}<span class="pp-both"><Icon name="gamepad" size={14} />{$_('ppage.games_both', { values: { count: common.size } })}</span>{/if}
	{#if steam}<a class="pp-head__link" href={steam} target="_blank" rel="noopener noreferrer">{$_('ppage.steam_profile')}<Icon name="arrowUpRight" size={14} /></a>{/if}
	{#if own}<button type="button" class="w-btn w-btn--sm w-btn--quiet pp-head__link" onclick={() => openGames()}>{$_('ppage.games_edit')}</button>{/if}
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
			<li>
				<button type="button" class="pp-cover" style:background={gameCover(game.key)} aria-expanded={picked === game.key} onclick={() => (picked = picked === game.key ? '' : game.key)}>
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
{#if own && phase === 'ready'}<p class="pp-quiet">{hidden ? $_('ppage.games_private_count', { values: { count: hidden } }) : ''} {$_('ppage.games_promise')}</p>{/if}
