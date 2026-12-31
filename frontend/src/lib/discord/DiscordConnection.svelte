<!--
	Everything about the connection itself: not set up, not connected, waiting for Discord, and what
	is kept once it is there. One of them at a time.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { confirmAction } from '$lib/confirm';
	import DiscordStamp from './DiscordStamp.svelte';
	import DiscordTroubleLine from './DiscordTroubleLine.svelte';
	import { cancelDiscord, connectDiscord, disconnectDiscord, discord, finishDiscord } from './discordCompanion';
	import { DISCORD_HOME } from './discordLinks';

	let code = $state('');
	const status = $derived($discord.status);
	const waiting = $derived($discord.waiting);
	const account = $derived(status?.account ?? null);
	const when = $derived.by(() => {
		const at = new Date(status?.linkedAt ?? NaN);
		return Number.isNaN(at.getTime()) ? '' : at.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
	});
	// The code this window heard goes into the field too: with the line down, one press is left to do.
	$effect(() => { if ($discord.code) code = $discord.code; });

	async function finish(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (await finishDiscord(code)) code = '';
	}

	async function disconnect(): Promise<void> {
		if (await confirmAction({ title: $_('discord.disconnect_ask'), body: $_('discord.disconnect_body'), confirm: $_('discord.disconnect'), danger: true })) await disconnectDiscord();
	}
</script>

{#if waiting}
	<section class="part">
		<h2>{$_('discord.waiting_title')}</h2>
		<p>{$_('discord.waiting_body')}</p>
		<form onsubmit={finish}>
			<label for="discord-code">{$_('discord.code_label')}</label>
			<div class="line">
				<input id="discord-code" class="w-field code" bind:value={code} autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="12" placeholder="ABCD 2345" />
				<button type="submit" class="w-btn w-btn--primary" disabled={$discord.busy || code.replace(/[^a-z0-9]/gi, '').length < 8}>{$_('discord.code_use')}</button>
			</div>
		</form>
		<DiscordTroubleLine />
		<div class="line">
			<a class="w-btn w-btn--sm" href={waiting.authorizeUrl} target="_blank" rel="noopener">{$_('discord.waiting_again')} <Icon name="externalLink" size={14} /></a>
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={cancelDiscord}>{$_('common.cancel')}</button>
		</div>
	</section>
{:else if status?.linked}
	<section class="part">
		<div class="who">
			<DiscordStamp name={account?.globalName || account?.username || '?'} src={account?.avatarUrl ?? null} size={56} round />
			<div>
				<h2>{account?.globalName || account?.username}</h2>
				<p>@{account?.username}{#if when}{' · '}{$_('discord.list_from', { values: { when } })}{/if}</p>
			</div>
		</div>
		<DiscordTroubleLine />
		<div class="line">
			{#if status.configured}<button type="button" class="w-btn" disabled={$discord.busy} onclick={connectDiscord}><Icon name="refresh" size={14} /> {$_('discord.refresh')}</button>{/if}
			<button type="button" class="w-btn w-btn--danger" disabled={$discord.busy} onclick={disconnect}>{$_('discord.disconnect')}</button>
		</div>
		<p class="small">{status.configured ? $_('discord.refresh_why') : $_('discord.no_refresh')}</p>
	</section>
	<section class="part">
		<h3>{$_('discord.kept_title')}</h3>
		<ul class="facts">
			<li>{$_('discord.kept_what')}</li>
			<li>{$_('discord.kept_who')}</li>
			<li>{$_('discord.kept_never')}</li>
		</ul>
	</section>
{:else if status?.configured}
	<section class="part">
		<h2>{$_('discord.connect_title')}</h2>
		<p>{$_('discord.connect_body')}</p>
		<DiscordTroubleLine />
		<div class="line">
			<button type="button" class="w-btn w-btn--primary" disabled={$discord.busy} aria-busy={$discord.busy} onclick={connectDiscord}>{$_('discord.connect')}</button>
			<a class="w-btn w-btn--quiet" href={DISCORD_HOME} target="_blank" rel="noopener noreferrer">{$_('discord.just_open')} <Icon name="externalLink" size={14} /></a>
		</div>
		<ul class="facts small">
			<li>{$_('discord.connect_asks')}</li>
			<li>{$_('discord.kept_who')}</li>
			<li>{$_('discord.kept_never')}</li>
		</ul>
	</section>
{:else if status}
	<section class="part">
		<h2>{$_('discord.off_title')}</h2>
		<p>{$_('discord.off_body')}</p>
		<div class="line"><a class="w-btn w-btn--primary" href={DISCORD_HOME} target="_blank" rel="noopener noreferrer">{$_('discord.just_open')} <Icon name="externalLink" size={14} /></a></div>
	</section>
{:else if $discord.loading}
	<p class="part" role="status">{$_('common.loading')}</p>
{:else}
	<div class="part"><DiscordTroubleLine /></div>
{/if}

<style>
	.part {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 12px;
		max-width: 56ch;
		margin: 0;
	}
	.part + .part {
		margin-top: 28px;
		padding-top: 20px;
		border-top: var(--w-bw) solid var(--w-line);
	}
	h2,
	h3,
	p,
	.facts {
		margin: 0;
	}
	p,
	.facts,
	label {
		color: var(--w-mute);
		font: var(--w-t-ui);
		line-height: 1.55;
	}
	.facts {
		display: grid;
		gap: 6px;
		padding-left: 1.2em;
	}
	.small {
		font: var(--w-t-small);
		line-height: 1.55;
	}
	form {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.line {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.code {
		width: 9.5em;
		font: var(--w-t-mono);
		font-size: 16px;
		letter-spacing: 0.08em;
		text-transform: uppercase;
	}
	.who {
		display: flex;
		align-items: center;
		gap: 14px;
	}
</style>
