<!-- Badges this server gave somebody, and the Steam achievements they picked. The page has the words already. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { percent } from '$lib/profilePage/achievements';
	import type { PageBlock } from '$lib/profilePage/model';
	import type { UserBadge } from '$lib/socket-types';
	import AchievementMark from '$lib/games/AchievementMark.svelte';

	let { block, badges }: { block: PageBlock; badges: readonly UserBadge[] } = $props();
</script>

<div class="pp-head"><h4>{block.title.trim() || $_('ppage.type_badges')}</h4></div>
{#if badges.length}
	<ul class="pp-badges">
		{#each badges as badge (badge.id)}<li><span aria-hidden="true">{badge.icon}</span>{badge.label}</li>{/each}
	</ul>
{/if}
{#if block.achievements.length}
	<ul class="pp-feats">
		{#each block.achievements as one (`${one.app} ${one.id}`)}
			<li>
				<AchievementMark app={one.app} icon={one.icon} />
				<div>
					<strong>{one.name}</strong>
					{#if one.text}<p>{one.text}</p>{/if}
					<small>{one.game}{#if one.rare !== null}{' · '}{$_('ppage.feat_rare', { values: { percent: percent(one.rare) } })}{/if}</small>
				</div>
			</li>
		{/each}
	</ul>
{/if}
