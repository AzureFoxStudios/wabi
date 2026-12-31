<!--
	The person's Discord servers. Beside the stage a row opens the server's page in Wabi. On a phone
	(`direct`) a row goes straight to Discord, which there means the Discord app, and the button behind
	it opens the page.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import DiscordStamp from './DiscordStamp.svelte';
	import { discord, discordGuild, discordView, showGuild } from './discordCompanion';
	import { discordLink, guildRole } from './discordLinks';

	let { direct = false, onpick }: { direct?: boolean; onpick?: () => void } = $props();

	const SEARCH_FROM = 9;
	let wanted = $state('');
	const all = $derived($discord.status?.guilds ?? []);
	const shown = $derived.by(() => {
		const words = wanted.trim().toLocaleLowerCase();
		return words && all.length >= SEARCH_FROM ? all.filter((guild) => guild.name.toLocaleLowerCase().includes(words)) : all;
	});

	function pick(id: string): void {
		showGuild(id);
		onpick?.();
	}
</script>

{#if all.length >= SEARCH_FROM}
	<label class="search w-field w-field--chrome">
		<Icon name="search" size={14} />
		<input type="search" bind:value={wanted} placeholder={$_('discord.search')} aria-label={$_('discord.search')} />
	</label>
{/if}
<ul class="servers" class:direct>
	{#each shown as guild (guild.id)}
		{@const role = guildRole(guild)}
		{@const here = !direct && $discordView !== 'connection' && $discordGuild?.id === guild.id}
		<li>
			{#if direct}
				<a class="row" href={discordLink(guild.id)} target="_blank" rel="noopener noreferrer">
					<DiscordStamp name={guild.name} src={guild.iconUrl} size={40} />
					<span class="words"><span class="name">{guild.name}</span>{#if role !== 'member'}<span class="role">{$_(`discord.role_${role}`)}</span>{/if}</span>
				</a>
				<button type="button" class="w-ibtn more" aria-label={$_('discord.more_about', { values: { name: guild.name } })} onclick={() => pick(guild.id)}><Icon name="chevRight" size={18} /></button>
			{:else}
				<button type="button" class="row" class:here aria-current={here ? 'page' : undefined} title={guild.name} onclick={() => pick(guild.id)}>
					<DiscordStamp name={guild.name} src={guild.iconUrl} size={32} />
					<span class="words"><span class="name">{guild.name}</span>{#if role !== 'member'}<span class="role">{$_(`discord.role_${role}`)}</span>{/if}</span>
				</button>
			{/if}
		</li>
	{:else}
		<li class="none">{wanted.trim() ? $_('discord.search_none') : $_('discord.no_servers')}</li>
	{/each}
</ul>

<style>
	.search {
		flex: none;
		box-sizing: border-box;
		width: calc(100% - 16px);
		margin: 0 8px 8px;
	}
	.servers {
		display: flex;
		flex-direction: column;
		gap: 2px;
		margin: 0;
		padding: 0 8px 12px;
		list-style: none;
	}
	li {
		display: flex;
		align-items: center;
	}
	.row {
		display: flex;
		flex: 1 1 auto;
		align-items: center;
		gap: 10px;
		box-sizing: border-box;
		min-width: 0;
		min-height: 44px;
		margin: 0;
		padding: 5px 8px;
		border: 0;
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--w-text);
		font: var(--w-t-label);
		text-align: left;
		text-decoration: none;
		cursor: pointer;
	}
	/* A finger leaves its hover behind on the row it pressed. */
	@media (hover: hover) {
		.row:hover {
			background: color-mix(in srgb, var(--w-raise) 70%, transparent);
		}
	}
	.row.here {
		background: var(--w-raise);
	}
	.row:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	.words {
		display: flex;
		flex-direction: column;
		gap: 1px;
		min-width: 0;
	}
	.name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.role,
	.none {
		color: var(--w-faint);
		font: var(--w-t-small);
	}
	.none {
		padding: 8px;
	}
	.direct .row {
		min-height: 56px;
	}
	.more {
		flex: none;
		width: 44px;
		height: 44px;
	}
	/* The 60px column between phone and desktop: pictures only, the names are in the titles. */
	@container discord-list (max-width: 120px) {
		.search,
		.words {
			display: none;
		}
		.row {
			justify-content: center;
			padding: 5px 0;
		}
	}
</style>
