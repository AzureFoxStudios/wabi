<!--
	Discord on the stage. It covers Wabi's page and nothing else: a call in Wabi keeps its bar below,
	and somebody who rings still gets through. On a phone it is a page of its own, the list first.
	What can't be here is in docs/features/DISCORD_COMPANION.md.
-->
<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import DiscordConnection from '$lib/discord/DiscordConnection.svelte';
	import DiscordServerList from '$lib/discord/DiscordServerList.svelte';
	import DiscordServerPage from '$lib/discord/DiscordServerPage.svelte';
	import DiscordTroubleLine from '$lib/discord/DiscordTroubleLine.svelte';
	import { closeDiscord, discord, discordGuild, discordView } from '$lib/discord/discordCompanion';

	/** `alone`: no column beside it, so the list and the way back are here. On a phone rows open the Discord app. */
	let { phone = false, alone = phone }: { phone?: boolean; alone?: boolean } = $props();
	let first = $state<HTMLElement | null>(null);
	let body = $state<HTMLElement | null>(null);

	const linked = $derived($discord.status?.linked === true);
	const connection = $derived(!linked || $discordView === 'connection');
	const list = $derived(alone && !connection && $discordView === 'list');

	// It covers what was pressed, so the reading position goes along; beside the column it stays there.
	onMount(() => { if (alone) first?.focus({ preventScroll: true }); });

	// What had the keyboard is gone with the part it stood in: go on at the top of the new one.
	const part = $derived(`${connection} ${list} ${linked} ${$discord.waiting !== null}`);
	$effect(() => {
		void part;
		void tick().then(() => {
			const top = body?.querySelector<HTMLElement>('h1, h2');
			if (!top || (document.activeElement && document.activeElement !== document.body)) return;
			top.tabIndex = -1;
			top.focus({ preventScroll: true });
		});
	});

	function back(): void {
		if (alone && linked && $discordView !== 'list') discordView.set('list');
		else closeDiscord();
	}
</script>

<section class="discord-stage" class:phone aria-label="Discord">
	{#if alone}
		<header>
			<button type="button" class="w-ibtn" bind:this={first} aria-label={list || !linked ? $_('discord.back') : $_('discord.servers')} onclick={back}><Icon name="arrowLeft" size={20} /></button>
			<strong>Discord</strong>
			{#if list}<button type="button" class="w-ibtn" aria-label={$_('discord.connection')} onclick={() => discordView.set('connection')}><Icon name="gear" size={20} /></button>{/if}
		</header>
	{/if}
	<div class="body" class:flush={list} bind:this={body}>
		{#if connection}
			<DiscordConnection />
		{:else if list}
			<DiscordTroubleLine />
			<DiscordServerList direct={phone} />
		{:else if $discordGuild}
			<DiscordServerPage guild={$discordGuild} />
		{:else}
			<p>{$_('discord.no_servers')}</p>
		{/if}
	</div>
</section>

<style>
	/* Over the masthead, the page and the live strip, above a call's bar. Wabi's page stays laid out
	   underneath, so no scroll position moves. */
	.discord-stage ~ :global(:is(.stage-bar, .chat-surface, .voice-live-strip)) {
		visibility: hidden;
	}
	.discord-stage:has(~ :global(.docked-bar)) {
		bottom: var(--w-foot);
	}
	.phone.discord-stage:has(~ :global(.docked-bar)) {
		bottom: 60px;
	}
	.discord-stage {
		position: absolute;
		inset: 0;
		z-index: 1;
		display: flex;
		flex-direction: column;
		min-height: 0;
		background: var(--w-bg);
		color: var(--w-text);
	}
	header {
		flex: none;
		display: flex;
		align-items: center;
		gap: 6px;
		box-sizing: border-box;
		height: calc(52px + env(safe-area-inset-top, 0px));
		padding: env(safe-area-inset-top, 0px) 6px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	header .w-ibtn {
		width: 44px;
		height: 44px;
	}
	header strong {
		flex: 1 1 auto;
		font: var(--w-t-label);
		font-weight: 600;
	}
	.body {
		flex: 1 1 auto;
		box-sizing: border-box;
		width: 100%;
		max-width: 820px;
		min-height: 0;
		margin: 0 auto;
		padding: 32px var(--w-gutter, 24px) 48px;
		overflow-y: auto;
		container-type: inline-size;
	}
	.body :global(:is(h1, h2):focus) {
		outline: none;
	}
	.phone .body {
		padding: 18px 16px 32px;
	}
	.phone .body.flush {
		padding: 10px 0 24px;
	}
</style>
