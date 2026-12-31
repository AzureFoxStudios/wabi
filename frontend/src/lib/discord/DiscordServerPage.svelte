<!--
	One Discord server, as far as it can be shown honestly: its own picture and name, who is around
	(from its public widget, when it has one; the browser asks Discord itself), and the channels the
	person put here. Every row opens Discord.
-->
<script lang="ts">
	import { tick } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import DiscordStamp from './DiscordStamp.svelte';
	import DiscordTroubleLine from './DiscordTroubleLine.svelte';
	import { changePlaces, discord, showGuild } from './discordCompanion';
	import { discordLink, guildRole, MAX_PLACES, readChannelLink, type DiscordGuild } from './discordLinks';
	import { askWidget, type WidgetAnswer } from './discordWidget';

	let { guild }: { guild: DiscordGuild } = $props();

	const SHOWN_FACES = 5;
	/** By itself: every answer of the server brings the same guild as a new object. */
	const id = $derived(guild.id);
	const role = $derived(guildRole(guild));
	const places = $derived($discord.status?.places ?? []);
	const mine = $derived(places.filter((place) => place.guildId === guild.id));
	const count = (value: number) => new Intl.NumberFormat($currentLocale || 'en').format(value);

	let widget = $state<WidgetAnswer>(null);
	$effect(() => {
		const stop = new AbortController();
		const late = setTimeout(() => stop.abort(), 20_000);
		widget = null;
		void askWidget(id, stop.signal).then((answer) => { if (!stop.signal.aborted) widget = answer; });
		return () => { clearTimeout(late); stop.abort(); };
	});
	const around = $derived(widget && widget !== 'off' ? widget : null);
	const voice = $derived([...(around?.voice ?? [])].sort((a, b) => Number(b.people.length > 0) - Number(a.people.length > 0)));

	let adding = $state(false);
	let link = $state('');
	let name = $state('');
	let wrong = $state('');
	let field = $state<HTMLElement | null>(null);
	let opener = $state<HTMLElement | null>(null);
	$effect(() => { void id; adding = false; });

	async function show(form: boolean): Promise<void> {
		adding = form;
		wrong = '';
		await tick();
		(form ? field : opener)?.focus();
	}

	async function remove(channelId: string): Promise<void> {
		if (!(await changePlaces({ remove: channelId }))) return;
		await tick();
		opener?.focus();
	}

	async function add(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		const found = readChannelLink(link);
		if (!found) return void (wrong = 'discord.place_no_link');
		if (!$discord.status?.guilds.some((each) => each.id === found.guildId)) return void (wrong = 'discord.place_other_server');
		if (places.length >= MAX_PLACES) return void (wrong = 'discord.place_full');
		wrong = '';
		if (!(await changePlaces({ add: { ...found, name: name.trim().replace(/^#\s*/, '') } }))) return;
		link = name = '';
		await show(false);
		// The link decides where a channel belongs, not the page that happened to be open.
		if (found.guildId !== guild.id) showGuild(found.guildId);
	}
</script>

<div class="page">
	<div class="top" class:banner={guild.bannerUrl}>
		{#if guild.bannerUrl}<img class="banner-picture" src={guild.bannerUrl} alt="" referrerpolicy="no-referrer" onerror={(event) => event.currentTarget.remove()} />{/if}
		<div class="id">
			<DiscordStamp name={guild.name} src={guild.iconUrl} size={72} />
			<div class="id-words">
				<h1>{guild.name}</h1>
				<p class="numbers">
					{#if around}<span><i class="online" aria-hidden="true"></i>{$_('discord.online', { values: { count: count(around.online) } })}</span>{/if}
					{#if guild.members}<span>{$_('discord.members', { values: { count: count(guild.members) } })}</span>{/if}
					{#if role !== 'member'}<span>{$_(`discord.role_${role}`)}</span>{/if}
				</p>
			</div>
			<a class="w-btn w-btn--primary go" href={discordLink(guild.id)} target="_blank" rel="noopener noreferrer">{$_('discord.open')} <Icon name="externalLink" size={14} /></a>
		</div>
	</div>

	<section aria-labelledby="discord-places">
		<header><h2 id="discord-places">{$_('discord.places_title')}</h2>
			{#if !adding}<button type="button" class="w-btn w-btn--sm" bind:this={opener} onclick={() => void show(true)}><Icon name="plus" size={14} /> {$_('discord.place_add')}</button>{/if}
		</header>
		{#if mine.length}
			<ul class="rows">
				{#each mine as place (place.channelId)}
					<li>
						<a href={discordLink(place.guildId, place.channelId)} target="_blank" rel="noopener noreferrer"><Icon name="hash" size={16} /><span class="cut">{place.name}</span></a>
						<button type="button" class="w-ibtn" disabled={$discord.busy} aria-label={$_('discord.place_remove', { values: { name: place.name } })} onclick={() => void remove(place.channelId)}><Icon name="x" size={14} /></button>
					</li>
				{/each}
			</ul>
		{:else if !adding}
			<p>{$_('discord.places_none')}</p>
		{/if}
		{#if adding}
			<form onsubmit={add}>
				<label>{$_('discord.place_link')}<input class="w-field" bind:value={link} bind:this={field} inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://discord.com/channels/…" aria-invalid={wrong ? 'true' : undefined} aria-describedby="discord-place-help" /></label>
				<label>{$_('discord.place_name')}<input class="w-field" bind:value={name} maxlength="100" autocomplete="off" placeholder="general" /></label>
				<p id="discord-place-help" class:wrong>{wrong ? $_(wrong) : $_('discord.place_how')}</p>
				<div class="line">
					<button type="submit" class="w-btn w-btn--sm w-btn--primary" disabled={$discord.busy || !link.trim() || !name.trim()}>{$_('discord.place_keep')}</button>
					<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => void show(false)}>{$_('common.cancel')}</button>
				</div>
			</form>
		{/if}
		<DiscordTroubleLine />
	</section>

	{#if voice.length}
		<section aria-labelledby="discord-voice">
			<header><h2 id="discord-voice">{$_('discord.voice_title')}</h2></header>
			<ul class="rows">
				{#each voice as channel (channel.id)}
					<li>
						<a href={discordLink(guild.id, channel.id)} target="_blank" rel="noopener noreferrer">
							<Icon name="voice" size={16} /><span class="cut">{channel.name}</span>
							{#if channel.people.length}
								<span class="faces" aria-hidden="true">{#each channel.people.slice(0, SHOWN_FACES) as person, at (at)}<DiscordStamp name={person.name} src={person.pictureUrl} size={24} round />{/each}</span>
								<span class="in-it">{channel.people.slice(0, 2).map((person) => person.name).join(', ')}{#if channel.people.length > 2}&nbsp;+{channel.people.length - 2}{/if}</span>
							{/if}
						</a>
					</li>
				{/each}
			</ul>
		</section>
	{:else if widget === 'off' && role !== 'member'}
		<p class="hint">{$_('discord.widget_off')}</p>
	{/if}
</div>

<style>
	.page {
		display: flex;
		flex-direction: column;
		gap: 28px;
	}
	.top {
		position: relative;
		overflow: hidden;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-lg, var(--radius-md));
		background: var(--w-bg2);
	}
	.banner-picture {
		display: block;
		width: 100%;
		height: clamp(96px, 22cqw, 200px);
		object-fit: cover;
	}
	.id {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 16px;
		padding: 18px;
	}
	.id-words {
		flex: 1 1 200px;
		min-width: 0;
	}
	h1 {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.numbers {
		display: flex;
		flex-wrap: wrap;
		gap: 2px 14px;
		margin: 4px 0 0;
	}
	.online {
		display: inline-block;
		width: 8px;
		height: 8px;
		margin-right: 6px;
		border-radius: 50%;
		background: var(--w-ok);
	}
	section {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding-bottom: 8px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	h2 {
		margin: 0;
	}
	p,
	.hint,
	label {
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-label);
		line-height: 1.55;
	}
	.hint {
		max-width: 60ch;
	}
	.rows {
		display: flex;
		flex-direction: column;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	li {
		display: flex;
		align-items: center;
	}
	.rows a {
		display: flex;
		flex: 1 1 auto;
		align-items: center;
		gap: 10px;
		min-width: 0;
		min-height: 40px;
		padding: 4px 8px;
		border-radius: var(--radius-md);
		color: var(--w-text);
		font: var(--w-t-label);
		text-decoration: none;
	}
	@media (hover: hover) {
		.rows a:hover {
			background: color-mix(in srgb, var(--w-raise) 70%, transparent);
		}
	}
	.rows a:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	.rows a > :global(svg) {
		flex: none;
		color: var(--w-mute);
	}
	.cut,
	.in-it {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.faces {
		display: flex;
		flex: none;
		margin-left: auto;
	}
	.faces > :global(* + *) {
		margin-left: -6px;
	}
	.in-it {
		flex: 0 1 auto;
		max-width: 45%;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	form {
		display: flex;
		flex-direction: column;
		gap: 10px;
		max-width: 460px;
	}
	form label {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	.wrong {
		color: var(--w-danger);
	}
	.line {
		display: flex;
		gap: 8px;
	}
</style>
