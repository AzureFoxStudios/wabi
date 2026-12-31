<!--
  The Discord companion's sidebar (design contract §8.1). It stands in the same column as
  ChannelSidebar and is never a second sidebar: `MainLayout.svelte` swaps the two inside the
  one `.channel-sidebar-container`, so the width, the resize edge, the compact band and the
  phone drawer are the ones already there.

  Top to bottom, on the mask's own two running rules:
  1. Masthead row A: the mark, "Discord" over "Companion", and the way back to Wabi.
     Row B: whose connection this is, on one line, in words.
  2. The server list, from OAuth's `guilds` scope: a stamp (the server's picture, or its
     letters), its name, and what the person may do there. Nothing else exists to show.
  3. The foot: "Manage connection", and one line that says this connection is theirs alone.

  Every state is a real one: asking, not set up on this server, not connected, empty, and
  failed. A failed answer keeps the last list on screen and says so under it.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import {
		closeDiscordCompanion,
		connectDiscord,
		discordGuilds,
		discordConnection,
		loadDiscordStatus,
		selectDiscordGuild,
		selectedDiscordGuild,
		showDiscordConnection,
		discordView
	} from '$lib/discord/discordCompanion';
	import { discordWebHome, guildInitials, guildRole, safeDiscordImageUrl } from '$lib/discord/discordLinks';
	import type { DiscordGuild } from '$lib/discord/discordTypes';

	interface Props {
		/** The phone drawer's close button; the desktop column has no close button of its own. */
		onclose?: () => void;
	}
	let { onclose }: Props = $props();

	let brokenIcons = $state<Record<string, true>>({});

	const status = $derived($discordConnection.status);
	const phase = $derived($discordConnection.phase);
	const configured = $derived(status?.configured === true);
	const linked = $derived(status?.linked === true);
	const guilds = $derived($discordGuilds);
	const errorKey = $derived($discordConnection.errorKey);
	const accountName = $derived(status?.account?.globalName || status?.account?.username || '');

	function roleWords(guild: DiscordGuild): string {
		const role = guildRole(guild);
		return $_(`discord.role_${role}`);
	}

	function mark(guild: DiscordGuild): string | null {
		if (brokenIcons[guild.id]) return null;
		return safeDiscordImageUrl(guild.iconUrl);
	}
</script>

<nav class="channel-sidebar discord-sidebar" class:nav-right={false} aria-label={$_('discord.rail_tile')}>
	<header class="sb-mast">
		<div class="sb-head">
			{#if onclose}
				<button type="button" class="mobile-close-btn w-ibtn" aria-label={$_('discord.close_list')} onclick={() => onclose?.()}>
					<Icon name="x" size={20} />
				</button>
			{/if}
			<span class="discord-mark" aria-hidden="true"></span>
			<span class="discord-mast">
				<span class="discord-mast-name">{$_('discord.rail_tile')}</span>
				<span class="discord-mast-sub">{$_('discord.companion_word')}</span>
			</span>
			<Tooltip text={$_('discord.back_to_wabi')} placement="right">
				<button
					type="button"
					class="w-ibtn discord-back"
					aria-label={$_('discord.back_to_wabi')}
					onclick={() => closeDiscordCompanion()}
				>
					<Icon name="arrowLeft" size={16} />
				</button>
			</Tooltip>
		</div>
		<div class="sb-search-row discord-session-row">
			{#if phase === 'loading' && !status}
				<span class="discord-session">{$_('discord.asking')}</span>
			{:else if linked}
				<span class="discord-session discord-session--linked">
					<span class="w-dot w-dot--ok" aria-hidden="true"></span>
					<span class="discord-session-name">{accountName || $_('discord.your_account')}</span>
				</span>
			{:else}
				<span class="discord-session">
					<span class="w-dot w-dot--off" aria-hidden="true"></span>
					{$_('discord.not_connected')}
				</span>
			{/if}
		</div>
	</header>

	<div class="channel-list discord-list">
		{#if phase === 'loading' && !status}
			<!-- A real loading state where the list will be, never a blank column (§7.16). -->
			<div class="w-skel-stack" aria-busy="true" aria-label={$_('discord.loading')}>
				{#each [0, 1, 2, 3] as row (row)}
					<div class="w-skel-row"><span class="w-skel w-skel--disc"></span><span class="w-skel-stack"><span class="w-skel"></span></span></div>
				{/each}
			</div>
		{:else if phase === 'error' && !status}
			<div class="discord-side-note" role="alert">
				<p class="discord-side-note-title">{$_('discord.error_title')}</p>
				<p>{$_(errorKey ?? 'discord.error_failed')}</p>
				<button type="button" class="w-btn w-btn--sm" onclick={() => void loadDiscordStatus()}>{$_('discord.retry')}</button>
			</div>
		{:else if !configured && !linked}
			<div class="discord-side-note">
				<p class="discord-side-note-title">{$_('discord.not_configured_title')}</p>
				<p>{$_('discord.not_configured_body')}</p>
				<a class="w-btn w-btn--sm" href={discordWebHome()} target="_blank" rel="noopener noreferrer">
					{$_('discord.open_in_browser')}
				</a>
			</div>
		{:else if !linked}
			<div class="discord-side-note">
				<p class="discord-side-note-title">{$_('discord.disconnected_title')}</p>
				<p>{$_('discord.disconnected_body')}</p>
				<button
					type="button"
					class="w-btn w-btn--sm w-btn--primary"
					disabled={$discordConnection.linking}
					aria-busy={$discordConnection.linking}
					onclick={() => void connectDiscord()}
				>
					{$discordConnection.linking ? $_('discord.linking_wait') : $_('discord.connect')}
				</button>
			</div>
		{:else}
			<div class="sb-sec">
				<span class="w-kicker discord-kicker">{$_('discord.servers')}</span>
			</div>
			{#if guilds.length === 0}
				<div class="discord-side-note">
					<p class="discord-side-note-title">{$_('discord.no_servers')}</p>
					<p>{$_('discord.no_servers_body')}</p>
				</div>
			{:else}
				{#each guilds as guild (guild.id)}
					{@const image = mark(guild)}
					{@const active = $selectedDiscordGuild?.id === guild.id}
					<button
						type="button"
						class="discord-row"
						class:active
						aria-current={active ? 'page' : undefined}
						onclick={() => selectDiscordGuild(guild.id)}
					>
						<span class="discord-stamp" aria-hidden="true">
							{#if image}
								<img
									src={image}
									alt=""
									onerror={() => (brokenIcons = { ...brokenIcons, [guild.id]: true })}
								/>
							{:else}
								{guildInitials(guild.name)}
							{/if}
						</span>
						<span class="discord-row-text">
							<span class="discord-row-name">{guild.name}</span>
							<span class="discord-row-role">{roleWords(guild)}</span>
						</span>
					</button>
				{/each}
			{/if}
			{#if phase === 'error' && errorKey}
				<p class="discord-side-note discord-side-note--quiet" role="status">
					{$_(errorKey)}
					<button type="button" class="discord-linkish" onclick={() => void loadDiscordStatus()}>{$_('discord.retry')}</button>
				</p>
			{/if}
		{/if}
	</div>

	<div class="discord-foot">
		<button
			type="button"
			class="discord-manage"
			class:active={$discordView === 'connection'}
			aria-current={$discordView === 'connection' ? 'page' : undefined}
			onclick={() => showDiscordConnection()}
		>
			<Icon name="gear" size={15} />
			<span>{$_('discord.manage')}</span>
		</button>
		<p class="discord-foot-note">{$_('discord.connection_private_short')}</p>
	</div>
</nav>
