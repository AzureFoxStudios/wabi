<!--
	Discord's list in the sidebar's own column (design contract §8.1). `MainLayout.svelte` puts it where
	ChannelSidebar stands, so there is never a second sidebar, and the width, the resize edge and the
	narrow band are the ones already there.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import DiscordServerList from '$lib/discord/DiscordServerList.svelte';
	import DiscordStamp from '$lib/discord/DiscordStamp.svelte';
	import { closeDiscord, discord, discordView } from '$lib/discord/discordCompanion';

	/** The narrow band's drawer closes itself when a place was chosen. */
	let { onpick }: { onpick?: () => void } = $props();

	const status = $derived($discord.status);
	const name = $derived(status?.account?.globalName || status?.account?.username || '');
	const connection = $derived(!status?.linked || $discordView === 'connection');
</script>

<nav class="channel-sidebar discord-sidebar" aria-label={$_('discord.servers')}>
	<header>
		<button type="button" class="back" title={$_('discord.back')} aria-label={$_('discord.back')} onclick={closeDiscord}><Icon name="arrowLeft" size={16} /><span class="wide">{$_('discord.back')}</span></button>
	</header>
	<div class="list">
		{#if status?.linked}
			<h2 class="w-kicker wide">{$_('discord.servers')}</h2>
			<DiscordServerList {onpick} />
		{:else}
			<p class="wide">{$_('discord.list_later')}</p>
		{/if}
	</div>
	<footer>
		<button type="button" class="me" class:here={connection} aria-current={connection ? 'page' : undefined} title={$_('discord.connection')} onclick={() => { discordView.set('connection'); onpick?.(); }}>
			{#if status?.linked}<DiscordStamp {name} src={status.account?.avatarUrl ?? null} size={32} round />{:else}<Icon name="link" size={18} />{/if}
			<span class="me-words wide"><span class="cut">{status?.linked ? name : $_('discord.connection')}</span>{#if status?.linked}<span class="cut small">{$_('discord.connection')}</span>{/if}</span>
		</button>
	</footer>
</nav>

<style>
	/* Wabi's own column stays mounted underneath, so it comes back scrolled where it was. */
	.discord-sidebar ~ :global(.channel-sidebar) {
		visibility: hidden;
	}
	.discord-sidebar {
		position: absolute;
		inset: 0;
		display: flex;
		flex-direction: column;
		width: 100%;
		height: 100%;
		min-height: 0;
		container: discord-list / inline-size;
	}
	header {
		flex: none;
		display: flex;
		align-items: center;
		box-sizing: border-box;
		height: var(--w-head-a);
		padding: 0 8px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.back,
	.me {
		display: flex;
		align-items: center;
		gap: 10px;
		box-sizing: border-box;
		width: 100%;
		min-height: 36px;
		padding: 4px 8px;
		border: 0;
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--w-text);
		font: var(--w-t-label);
		text-align: left;
		cursor: pointer;
	}
	.back:hover,
	.me:hover {
		background: color-mix(in srgb, var(--w-raise) 70%, transparent);
	}
	.me.here {
		background: var(--w-raise);
	}
	.back:focus-visible,
	.me:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	.list {
		flex: 1 1 auto;
		min-height: 0;
		overflow-y: auto;
	}
	h2 {
		margin: 0;
		padding: 16px 16px 8px;
	}
	.list p {
		margin: 0;
		padding: 16px;
		color: var(--w-mute);
		font: var(--w-t-label);
		line-height: 1.5;
	}
	footer {
		flex: none;
		display: flex;
		align-items: center;
		box-sizing: border-box;
		min-height: var(--w-foot);
		padding: 8px;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.me-words {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.cut {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.small {
		color: var(--w-faint);
		font: var(--w-t-small);
	}
	@container discord-list (max-width: 120px) {
		.wide {
			display: none;
		}
		.back,
		.me {
			justify-content: center;
			padding: 4px 0;
		}
	}
</style>
