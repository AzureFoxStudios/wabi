<!-- Picking achievements for the page: a game, then the ones you have in it, rarest first. -->
<script lang="ts">
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { GameClient } from '$lib/games/client';
	import GameFind from '$lib/games/GameFind.svelte';
	import GameStrip from '$lib/games/GameStrip.svelte';
	import { steamAppId, type GameSelection, type LibraryGame } from '$lib/games/model';
	import { steamLibrary } from '$lib/games/steamLibrary.svelte';
	import { _ } from '$lib/i18n';
	import { MAX_ACHIEVEMENTS, percent, readAchievements, sameAchievement, type PageAchievement } from '$lib/profilePage/achievements';
	import type { PageBlock } from '$lib/profilePage/model';
	import type { UserBadge } from '$lib/socket-types';
	import AchievementMark from '$lib/games/AchievementMark.svelte';
	import SteamDoor from './SteamDoor.svelte';

	let { block = $bindable(), badges, picks, client, linked }: {
		block: PageBlock; badges: readonly UserBadge[]; picks: readonly GameSelection[]; client: GameClient; linked: boolean;
	} = $props();

	let game = $state<LibraryGame | null>(null);
	let list = $state.raw<PageAchievement[]>([]);
	let phase = $state<'idle' | 'loading' | 'available' | 'locked' | 'private' | 'none' | 'failed'>('idle');
	const ready = $derived(linked && steamLibrary.can?.achievements === true);
	// The games of the page first, then what is played most.
	const games = $derived.by(() => {
		const own = picks.filter((one) => steamAppId(one.key)).map(({ key, title }): LibraryGame => ({ key, title }));
		return [...own, ...steamLibrary.most.filter((one) => !own.some(({ key }) => key === one.key))].slice(0, 16);
	});
	const strip = $derived(game && !games.some(({ key }) => key === game!.key) ? [game, ...games] : games);
	const full = $derived(block.achievements.length >= MAX_ACHIEVEMENTS);
	const isOn = (one: PageAchievement) => block.achievements.some((other) => sameAchievement(other, one));

	async function open(next: LibraryGame) {
		if (game?.key === next.key && phase !== 'failed') { game = null; list = []; phase = 'idle'; return; }
		game = { key: next.key, title: next.title }; list = []; phase = 'loading';
		const mine = next.key;
		try {
			const answer = await client.request<{ availability: string; achievements: unknown }>('/steam/achievements', 'POST', { appId: Number(steamAppId(next.key)) });
			if (game?.key !== mine) return;
			list = readAchievements(answer.achievements, 200);
			phase = answer.availability === 'available' ? 'available' : answer.availability === 'locked' ? 'locked' : answer.availability === 'private' ? 'private' : answer.availability === 'none' ? 'none' : 'failed';
		} catch {
			if (game?.key === mine) phase = 'failed';
		}
	}
	function toggle(one: PageAchievement) {
		if (isOn(one)) block.achievements = block.achievements.filter((other) => !sameAchievement(other, one));
		else if (!full) block.achievements = [...block.achievements, one];
	}
</script>

<div class="pp-field"><span>{$_('pbadge.server')}</span>
	{#if badges.length}
		<ul class="pp-badges">{#each badges as badge (badge.id)}<li><span aria-hidden="true">{badge.icon}</span>{badge.label}</li>{/each}</ul>
	{:else}<p class="pp-quiet">{$_('pbadge.server_none')}</p>{/if}
</div>

<div class="pp-field"><span>{$_('pbadge.steam')}</span>
	{#if block.achievements.length}
		<ul class="pp-feats pp-feats--edit">
			{#each block.achievements as one (`${one.app} ${one.id}`)}
				<li>
					<AchievementMark app={one.app} icon={one.icon} size={36} />
					<div><strong>{one.name}</strong><small>{one.game}</small></div>
					<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('gpick.remove', { values: { title: one.name } })} title={$_('gpick.remove', { values: { title: one.name } })} onclick={() => toggle(one)}><Icon name="x" size={16} /></button>
				</li>
			{/each}
		</ul>
	{/if}
	{#if ready}
		<p class="pp-quiet">{$_(full ? 'pbadge.full' : 'pbadge.pick_game', { values: { count: MAX_ACHIEVEMENTS } })}</p>
		{#if strip.length}<GameStrip games={strip} label={$_('pbadge.games')} chosen={game?.key} onpick={open} />{/if}
		{#if steamLibrary.games.length > games.length}
			<GameFind {client} library={steamLibrary.games} taken={new Set()} store={false} typed={false} label={$_('pbadge.other_game')} placeholder={$_('pbadge.other_game')} onpick={(found) => { if (found.key !== game?.key) void open(found); }} />
		{/if}
		{#if game}
			<section class="pp-haves" aria-label={game.title} aria-busy={phase === 'loading'}>
				<h5>{game.title}</h5>
				{#if phase === 'available'}
					<ul>
						{#each list as one (one.id)}
							{@const on = isOn(one)}
							<li>
								<button type="button" aria-pressed={on} disabled={full && !on} onclick={() => toggle(one)}>
									<AchievementMark app={one.app} icon={one.icon} size={36} />
									<span><strong>{one.name}</strong><small>{one.text}{#if one.rare !== null}{one.text ? ' · ' : ''}{$_('ppage.feat_rare', { values: { percent: percent(one.rare) } })}{/if}</small></span>
									{#if on}<Icon name="check" size={16} />{/if}
								</button>
							</li>
						{/each}
					</ul>
				{:else}<p class="pp-quiet" role="status">{$_(`pbadge.${phase}`)}</p>{/if}
			</section>
		{/if}
	{:else}
		<SteamDoor {linked} text={$_('pbadge.link')} />
	{/if}
</div>
