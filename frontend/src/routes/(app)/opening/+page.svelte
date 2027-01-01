<!--
	What `/` shows on a server whose community has an address of its own (lib/place.ts). It belongs to no
	server in particular, so it names none, except the places this browser has been to.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _, currentLocale, getAvailableLocales, setAppLocale } from '$lib/i18n';
	import { readDestination } from '$lib/destination';
	import { homePath } from '$lib/place';
	import { listenForServiceWorkerNavigation } from '$lib/pwa/deepLink';
	import ItRuns from '$lib/pwa/ItRuns.svelte';
	import { openSavedServer, savedServers, type SavedServerView } from '$lib/savedServers';
	import { useServerForDestination } from '$lib/serverUrl';
	import { serverHostLabel } from '$lib/serverSwitcherLabels';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { initializeTheme } from '$lib/theme/initTheme';
	import '../../../styles/public-pages.css';

	const APP = 'https://github.com/AzureFoxStudios/wabi/releases/tag/dev';
	const GUIDE = 'https://github.com/AzureFoxStudios/wabi/blob/main/docs/deployment/SELF-HOST-GUIDE.md';

	onMount(() => {
		void initializeTheme(false);
		// A pressed notification brings the tab to the front that was used last. When it is this one, what
		// the notification is about opens in the community.
		return listenForServiceWorkerNavigation(({ kind, ...about }) => {
			const words = Object.entries({ wabiNav: kind, ...about }).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
			useServerForDestination('/');
			location.assign(`/?${new URLSearchParams(words)}`);
		});
	});

	const languages = getAvailableLocales();
	let typed = $state('');
	let problem = $state<'address' | 'here' | null>(null);
	let field: HTMLInputElement;
	let noPicture = $state<string[]>([]);

	/** The place on this very server has an address of its own; another server is found at its first page. */
	const addressOf = (server: SavedServerView) => (new URL(server.url).origin === location.origin ? location.origin + homePath() : server.url);

	function go(event: SubmitEvent) {
		event.preventDefault();
		const to = readDestination(typed);
		problem = to === 'here' ? 'here' : to ? null : 'address';
		if (problem) field.focus();
		else {
			useServerForDestination(to!);
			location.assign(to!);
		}
	}
	/** It opens here, where this browser is signed in. In a new tab it opens at its own address. */
	function open(event: MouseEvent, server: SavedServerView) {
		if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		openSavedServer(server);
	}
</script>

<svelte:head>
	<title>Wabi</title>
	<meta name="description" content={$_('opening_page.lede')} />
</svelte:head>

<div class="public-page">
	<a class="public-skip" href="#main-content">{$_('error_page.skip')}</a>
	<header class="public-header">
		<span class="public-home"><span class="public-mark" aria-hidden="true"></span><span>Wabi</span></span>
		<select class="w-field language" aria-label={$_('join_page.language')} value={$currentLocale} onchange={(event) => void setAppLocale(event.currentTarget.value)}>
			{#each languages as { code, label } (code)}<option value={code}>{label}</option>{/each}
		</select>
	</header>

	<main class="public-reading" id="main-content" tabindex="-1" aria-labelledby="page-title">
		<h1 id="page-title">{$_('opening_page.where_to')}</h1>
		<p class="public-lede">{$_('opening_page.lede')}</p>
		<p>{$_('opening_page.no_center')}</p>

		{#if $savedServers.length}
			<h2>{$_('opening_page.your_places')}</h2>
			<ul class="places">
				{#each $savedServers as server (server.url)}
					<li><a href={addressOf(server)} onclick={(event) => open(event, server)}>
						{#if server.effectiveIconUrl && !noPicture.includes(server.url)}
							<img class="face" src={server.effectiveIconUrl} alt="" onerror={() => noPicture.push(server.url)} />
						{:else}<span class="face" aria-hidden="true">{Array.from(server.effectiveName)[0]?.toLocaleUpperCase()}</span>{/if}
						<span class="name">{server.effectiveName}</span>
						<span class="address">{serverHostLabel(addressOf(server))}</span>
						<Icon name="chevRight" />
					</a></li>
				{/each}
			</ul>
			<h2>{$_('opening_page.elsewhere')}</h2>
		{/if}
		<form novalidate onsubmit={go} class:first={!$savedServers.length}>
			<label class="w-label" for="address">{$_('opening_page.address_label')}</label>
			<div class="row">
				<input class="w-field" id="address" bind:this={field} bind:value={typed} oninput={() => (problem = null)} placeholder="wabi.example.org" inputmode="url" enterkeyhint="go" autocomplete="url" autocapitalize="none" spellcheck="false" aria-invalid={!!problem || undefined} aria-describedby="address-foot" />
				<button class="w-btn w-btn--primary">{$_('opening_page.go')}</button>
			</div>
			<p class="w-field-foot" id="address-foot">
				{#if problem}<span class="w-field-error" role="alert"><Icon name="alert" />{problem === 'here'
					? $_('opening_page.problem_here', { values: { example: `${location.host}/name` } })
					: $_('opening_page.problem_address', { values: { example: 'wabi.example.org' } })}</span>{/if}
			</p>
		</form>

		<h2>{$_('opening_page.own_title')}</h2>
		<p>{$_('opening_page.own_text')}</p>
		<div class="row own">
			<a class="w-btn" href={APP}>{$_('opening_page.get_app')}</a>
			<a class="w-btn w-btn--quiet" href={GUIDE}>{$_('opening_page.on_server')}</a>
		</div>

		<footer class="public-footer">
			<p>{$_('opening_page.alpha')}</p>
			<nav class="public-nav" aria-label={$_('error_page.project_info')}>
				<a href="/privacy">{$_('error_page.privacy')}</a>
				<a href="/terms">{$_('error_page.terms')}</a>
				<a href="https://github.com/AzureFoxStudios/wabi">{$_('error_page.source_code')}</a>
			</nav>
		</footer>
	</main>
</div>
<ItRuns />

<style>
	.public-header {
		flex-direction: row;
		align-items: center;
		padding-block: 8px;
	}
	.language {
		width: auto;
		min-height: 44px;
	}
	.places {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.places li + li {
		border-top: var(--w-bw, 1px) solid var(--w-line);
	}
	.places a {
		display: flex;
		align-items: center;
		gap: 12px;
		min-height: 56px;
		text-decoration: none;
	}
	.places a > :global(svg) {
		flex: none;
		color: var(--w-mute);
	}
	.face {
		display: grid;
		flex: none;
		place-items: center;
		width: 32px;
		height: 32px;
		border-radius: 8px;
		object-fit: cover;
		background: var(--w-lift);
		color: var(--w-mute);
		font: var(--w-t-label);
	}
	.name {
		min-width: 0;
		font: var(--w-t-subhead);
		overflow-wrap: anywhere;
	}
	.address {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		color: var(--w-mute);
		font: var(--w-t-mono);
		text-align: end;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	@media (hover: hover) {
		.places a:hover .name {
			text-decoration: underline;
			text-underline-offset: 4px;
		}
	}
	.first {
		margin-top: 40px;
	}
	.row {
		display: flex;
		gap: 8px;
	}
	.row .w-field {
		flex: 1;
		min-width: 0;
		min-height: 44px;
	}
	.row .w-btn {
		min-height: 44px;
	}
	.own {
		flex-wrap: wrap;
		margin-top: 16px;
	}
	.public-reading .public-footer {
		flex-wrap: wrap;
		gap: 4px 24px;
	}
	.public-reading .public-footer p {
		font: var(--w-t-small);
	}
</style>
