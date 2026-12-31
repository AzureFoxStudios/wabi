<!--
  The Discord companion's page in center stage (design contract §8.2, §8.4).

  It is a page like any other workspace: its own masthead row, the stage's measure, and nothing
  that pretends to be Discord. What Discord allows Wabi to know through `identify` and `guilds`
  is shown as a card — the server's name, its picture, and what this person may do there — and
  every door out is an official Discord address, opened in the person's own browser or app.

  There is no channel list, no message list and no voice room here on purpose: Discord's pages
  refuse to be shown inside another page, Wabi does not go around that, and Wabi's server never
  carries Discord's content. `docs/features/DISCORD_COMPANION.md` says what was checked.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { brandName } from '$lib/branding';
	import { confirmAction } from '$lib/confirm';
	import { toast } from '$lib/toast';
	import {
		closeDiscordCompanion,
		completeDiscordLink,
		connectDiscord,
		disconnectDiscord,
		discordConnection,
		discordView,
		loadDiscordStatus,
		openDiscordCompanion,
		selectedDiscordGuild,
		showDiscordConnection
	} from '$lib/discord/discordCompanion';
	import { DISCORD_SCOPES, discordWebHome, guildInitials, guildRole, guildWebLink, safeDiscordImageUrl } from '$lib/discord/discordLinks';
	import { isTauriRuntime } from '$lib/tauri-platform';

	let iconBroken = $state(false);

	const status = $derived($discordConnection.status);
	const phase = $derived($discordConnection.phase);
	const linking = $derived($discordConnection.linking);
	const guild = $derived($selectedDiscordGuild);
	const configured = $derived(status?.configured === true);
	const linked = $derived(status?.linked === true);
	const errorKey = $derived($discordConnection.errorKey);
	const image = $derived(!iconBroken && guild ? safeDiscordImageUrl(guild.iconUrl) : null);
	const webLink = $derived(guild ? guildWebLink(guild.id) : null);
	const accountName = $derived(status?.account?.globalName || status?.account?.username || '');
	const accountInitials = $derived(accountName ? guildInitials(accountName) : '?');
	const linkedWhen = $derived.by(() => {
		const raw = status?.linkedAt;
		if (!raw) return '';
		const at = new Date(raw);
		return Number.isNaN(at.getTime()) ? '' : at.toLocaleString();
	});

	const desktop = isTauriRuntime();

	async function copyLink(): Promise<void> {
		if (!webLink) return;
		try {
			await navigator.clipboard.writeText(webLink);
			toast($_('discord.copied'));
		} catch {
			toast($_('discord.copy_failed'), { tone: 'error' });
		}
	}

	async function askToDisconnect(): Promise<void> {
		const yes = await confirmAction({
			title: $_('discord.disconnect_confirm_title'),
			body: $_('discord.disconnect_confirm_body', { values: { brand: brandName } }),
			confirm: $_('discord.disconnect'),
			danger: true
		});
		if (yes) await disconnectDiscord();
	}
</script>

<section class="discord-workspace" aria-label={$_('discord.workspace_label')}>
	<header class="discord-stage-head">
		<div class="discord-stage-title">
			<span class="w-kicker">{$_('discord.companion_word')}</span>
			<h1 class="discord-stage-name">
				{$discordView === 'connection' ? $_('discord.connection_heading') : guild?.name ?? $_('discord.rail_tile')}
			</h1>
			{#if $discordView !== 'connection' && guild}
				<span class="w-tag">{$_(`discord.role_${guildRole(guild)}`)}</span>
			{/if}
		</div>
		<div class="discord-stage-actions">
			{#if webLink && $discordView !== 'connection'}
				<a class="w-btn w-btn--sm w-btn--primary" href={webLink} target="_blank" rel="noopener noreferrer">
					{$_('discord.open_in_discord')}
					<Icon name="externalLink" size={14} />
				</a>
				<button type="button" class="w-btn w-btn--sm" onclick={() => void copyLink()}>{$_('discord.copy_link')}</button>
			{/if}
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => closeDiscordCompanion()}>
				<Icon name="arrowLeft" size={14} />
				{$_('discord.back_to_wabi')}
			</button>
		</div>
	</header>

	<div class="discord-body">
		{#if linking}
			<!-- The exchange happens on the server; the person sees that something is happening. -->
			<div class="discord-panel discord-panel--waiting" role="status" aria-live="polite">
				<span class="w-loadline" role="progressbar" aria-label={$_('discord.linking_wait')}></span>
				<h2>{$_('discord.linking_title')}</h2>
				<p>{$_('discord.linking_body')}</p>
				<button type="button" class="w-btn w-btn--sm" onclick={() => void completeDiscordLink()}>
					{$_('discord.finished')}
				</button>
			</div>
		{:else if phase === 'loading' && !status}
			<div class="discord-panel" aria-busy="true">
				<span class="w-loadline" role="progressbar" aria-label={$_('discord.loading')}></span>
				<p>{$_('discord.asking')}</p>
			</div>
		{:else if phase === 'error' && !status}
			<div class="discord-panel" role="alert">
				<h2>{$_('discord.error_title')}</h2>
				<p>{$_(errorKey ?? 'discord.error_failed')}</p>
				<button type="button" class="w-btn w-btn--sm" onclick={() => void loadDiscordStatus()}>{$_('discord.retry')}</button>
			</div>
		{:else if !configured && !linked}
			<div class="discord-panel">
				<h2>{$_('discord.not_configured_title')}</h2>
				<p>{$_('discord.not_configured_body')}</p>
				<div class="discord-panel-actions">
					<a class="w-btn w-btn--sm w-btn--primary" href={discordWebHome()} target="_blank" rel="noopener noreferrer">
						{$_('discord.open_in_browser')}
					</a>
					<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => closeDiscordCompanion()}>
						{$_('discord.back_to_wabi')}
					</button>
				</div>
				<div class="discord-setup">
					<p class="w-kicker">{$_('discord.setup_title')}</p>
					<p>{$_('discord.setup_env')}</p>
					{#if status?.redirectUri}
						<p class="discord-mono">{$_('discord.setup_redirect_uri')}</p>
						<code class="discord-code">{status.redirectUri}</code>
					{/if}
				</div>
			</div>
		{:else if !linked}
			<div class="discord-panel">
				<h2>{$_('discord.disconnected_title')}</h2>
				<p>{$_('discord.disconnected_body')}</p>
				<div class="discord-panel-actions">
					<button type="button" class="w-btn w-btn--sm w-btn--primary" onclick={() => void connectDiscord()}>
						{$_('discord.connect')}
					</button>
					<a class="w-btn w-btn--sm" href={discordWebHome()} target="_blank" rel="noopener noreferrer">
						{$_('discord.open_in_browser')}
					</a>
				</div>
			</div>
		{:else if $discordView === 'connection'}
			<div class="discord-panel">
				<div class="discord-account">
					<span class="discord-stamp discord-stamp--lg" aria-hidden="true">{accountInitials}</span>
					<span class="discord-account-text">
						<span class="discord-account-name">{accountName || $_('discord.your_account')}</span>
						{#if status?.account?.username && status.account.username !== accountName}
							<span class="w-mono discord-account-handle">@{status.account.username}</span>
						{/if}
						{#if linkedWhen}
							<span class="discord-account-when">{$_('discord.connected_at', { values: { when: linkedWhen } })}</span>
						{/if}
					</span>
				</div>
				<p>{$_('discord.connection_private')}</p>
				<p>{$_('discord.connection_nothing_kept')}</p>
				<p class="w-kicker discord-shared-title">{$_('discord.shared_title')}</p>
				<ul class="discord-list-plain">
					{#each DISCORD_SCOPES as scope (scope)}
						<li><Icon name="check" size={14} /> {$_(`discord.shared_${scope}`)}</li>
					{/each}
				</ul>
				<div class="discord-panel-actions">
					<button type="button" class="w-btn w-btn--sm" onclick={() => void connectDiscord()}>
						<Icon name="refresh" size={14} />
						{$_('discord.reconnect')}
					</button>
					<button type="button" class="w-btn w-btn--sm w-btn--danger" onclick={() => void askToDisconnect()}>
						{$_('discord.disconnect')}
					</button>
					<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => openDiscordCompanion()}>
						{$_('discord.back_to_servers')}
					</button>
				</div>
				<p class="discord-quiet">{$_('discord.reconnect_help')}</p>
				<div class="discord-setup">
					<p class="w-kicker">{$_('discord.setup_title')}</p>
					<p>{$_('discord.setup_env')}</p>
					{#if status?.redirectUri}
						<p class="discord-mono">{$_('discord.setup_redirect_uri')}</p>
						<code class="discord-code">{status.redirectUri}</code>
					{/if}
				</div>
			</div>
		{:else if guild}
			<div class="discord-server">
				<div class="discord-server-card">
					<span class="discord-stamp discord-stamp--xl" aria-hidden="true">
						{#if image}
							<img src={image} alt="" onerror={() => (iconBroken = true)} />
						{:else}
							{guildInitials(guild.name)}
						{/if}
					</span>
					<div class="discord-server-text">
						<h2>{guild.name}</h2>
						<p class="discord-server-role">{$_(`discord.role_${guildRole(guild)}`)} · {$_('discord.server_role_note')}</p>
						<p>{$_('discord.stage_note')}</p>
					</div>
				</div>
				<div class="discord-panel">
					<p class="w-kicker">{$_('discord.links_title')}</p>
					<p>{$_('discord.links_body')}</p>
					<div class="discord-panel-actions">
						{#if webLink}
							<a class="w-btn w-btn--sm w-btn--primary" href={webLink} target="_blank" rel="noopener noreferrer">
								{$_('discord.open_in_discord')}
								<Icon name="externalLink" size={14} />
							</a>
							<button type="button" class="w-btn w-btn--sm" onclick={() => void copyLink()}>{$_('discord.copy_link')}</button>
						{/if}
						<a class="w-btn w-btn--sm w-btn--quiet" href={discordWebHome()} target="_blank" rel="noopener noreferrer">
							{$_('discord.open_discord_home')}
						</a>
					</div>
					{#if desktop}
						<p class="discord-quiet">{$_('discord.desktop_note')}</p>
					{/if}
				</div>
			</div>
		{:else}
			<div class="discord-panel">
				<h2>{$_('discord.empty_title')}</h2>
				<p>{$_('discord.empty_body')}</p>
				<div class="discord-panel-actions">
					<a class="w-btn w-btn--sm" href={discordWebHome()} target="_blank" rel="noopener noreferrer">
						{$_('discord.open_in_browser')}
					</a>
					<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => showDiscordConnection()}>
						{$_('discord.manage')}
					</button>
				</div>
			</div>
		{/if}

		<div class="discord-facts">
			<section class="discord-fact">
				<h3>{$_('discord.not_embedded_title')}</h3>
				<p>{$_('discord.not_embedded_body')}</p>
			</section>
			<section class="discord-fact">
				<h3>{$_('discord.locked_title')}</h3>
				<p>{$_('discord.locked_body')}</p>
			</section>
		</div>
	</div>
</section>
