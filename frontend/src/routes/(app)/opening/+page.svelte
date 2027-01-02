<!--
	What `/` shows on a server whose community has an address of its own (lib/place.ts). It belongs to no
	server in particular, so it names none, except the places this browser has been to.

	The first screen is the way in: the places somebody has, or the field. What Wabi is stands below it,
	in lib/opening. Nothing here may put anything behind the "/": with a word or a # behind it, it is an
	old link into the community, and loading it again would open that instead.
-->
<script lang="ts">
	import { inkLogo } from '$lib/actions/inkLogo';
	import { onMount } from 'svelte';
	import { _, currentLocale, getAvailableLocales, setAppLocale } from '$lib/i18n';
	import { readDestination } from '$lib/destination';
	import { homePath } from '$lib/place';
	import { listenForServiceWorkerNavigation } from '$lib/pwa/deepLink';
	import ItRuns from '$lib/pwa/ItRuns.svelte';
	import { openSavedServer, savedServers, type SavedServerView } from '$lib/savedServers';
	import { resolveServerUrl, useServerForDestination } from '$lib/serverUrl';
	import { serverHostLabel } from '$lib/serverSwitcherLabels';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { initializeTheme } from '$lib/theme/initTheme';
	import Hill, { HOUSES } from '$lib/opening/Hill.svelte';
	import { motion, show } from '$lib/opening/motion.svelte';
	import Story from '$lib/opening/Story.svelte';
	import { storyWords } from '$lib/opening/words';
	import '../../../styles/public-pages.css';
	import '../../../styles/opening.css';

	$effect(() => storyWords($currentLocale));

	onMount(() => {
		void initializeTheme(false);
		const forget = motion.watch();
		// A pressed notification brings the tab to the front that was used last. When it is this one, what
		// the notification is about opens in the community.
		const unlisten = listenForServiceWorkerNavigation(({ kind, ...about }) => {
			const words = Object.entries({ wabiNav: kind, ...about }).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
			useServerForDestination('/');
			location.assign(`/?${new URLSearchParams(words)}`);
		});
		return () => {
			forget();
			unlisten();
		};
	});

	const languages = getAvailableLocales();
	let typed = $state('');
	let problem = $state<'address' | 'here' | null>(null);
	let field: HTMLInputElement;
	let main: HTMLElement;
	let noPicture = $state<string[]>([]);

	const known = $derived($savedServers.length > 0);
	/** More places than houses on the hill: then it makes room, and nobody gets a sign. */
	const many = $derived($savedServers.length > HOUSES.length);

	/** The place on this very server has an address of its own; another server is found at its first page. */
	const addressOf = (server: SavedServerView) => (server.url === location.origin ? location.origin + homePath() : server.url);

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
	/**
	 * It opens here, where this browser is signed in. In a new tab it opens at its own address. Another tab may
	 * have gone to another place since this page was loaded, so which one is open is asked now.
	 */
	function open(event: MouseEvent, { url }: SavedServerView) {
		if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		openSavedServer({ url, isActive: resolveServerUrl().url === url });
	}
	function skip(event: MouseEvent) {
		event.preventDefault();
		main.focus();
	}
</script>

<svelte:head>
	<title>Wabi</title>
	<meta name="description" content={$_('opening_page.lede')} />
</svelte:head>

<div class="public-page opening" class:still={!motion.runs}>
	<a class="public-skip" href="#main-content" onclick={skip}>{$_('error_page.skip')}</a>
	<header class="scene" class:known class:many>
		<div class="public-header wrap">
			<span class="public-home"><span class="public-mark" aria-hidden="true"></span><span>Wabi</span></span>
			{#if motion.welcome}
				{@const label = $_(motion.held ? 'opening_page.move_again' : 'opening_page.hold_still')}
				<button type="button" class="hold" title={label} aria-label={label} onclick={() => (motion.held = !motion.held)}><Icon name={motion.held ? 'play' : 'pause'} /></button>
			{/if}
			<span class="language">
				<select aria-label={$_('join_page.language')} value={$currentLocale} onchange={(event) => void setAppLocale(event.currentTarget.value)}>
					{#each languages as { code, label } (code)}<option value={code} lang={code}>{label}</option>{/each}
				</select>
				<Icon name="chevDown" size={16} />
			</span>
		</div>
		<div class="say wrap">
			{#if known}
				<h1>{$_('opening_page.where_to')}</h1>
			{:else}
				<h1>{$_('opening_page.headline')}</h1>
				<p class="read">{$_('opening_page.lede')}</p>
			{/if}
		</div>
		<Hill {known} small={many} signs={many ? [] : $savedServers.map((server) => ({ name: server.effectiveName, href: addressOf(server), open: (event) => open(event, server) }))} />
	</header>

	<main id="main-content" tabindex="-1" bind:this={main}>
		<div class="arrive wrap" class:known class:many>
			{#if known}
				<nav aria-labelledby="your-places">
					<h2 id="your-places">{$_('opening_page.your_places')}</h2>
					<ul class="places">
						{#each $savedServers as server, at (server.url)}
							<li><a href={addressOf(server)} onclick={(event) => open(event, server)}>
								{#if server.effectiveIconUrl && !noPicture.includes(server.url)}
									<img class="face" src={server.effectiveIconUrl} alt="" use:inkLogo onerror={() => noPicture.push(server.url)} />
								{:else if many}<span class="face" aria-hidden="true">{Array.from(server.effectiveName)[0]?.toLocaleUpperCase()}</span>
								{:else}<svg class="face" viewBox={HOUSES[at].view} preserveAspectRatio="xMidYMax slice" aria-hidden="true"><use href={HOUSES[at].id} /></svg>{/if}
								<span class="words"><span class="name">{server.effectiveName}</span>
								<span class="address">{serverHostLabel(addressOf(server))}</span></span>
								<Icon name="chevRight" />
							</a></li>
						{/each}
					</ul>
				</nav>
			{/if}
			<div class="ask">
				{#if !known}<h2>{$_('opening_page.where_to')}</h2>{/if}
				<form novalidate onsubmit={go}>
					<label class="w-label" for="address">{$_('opening_page.address_label')}</label>
					<div class="row">
						<input class="w-field" id="address" bind:this={field} bind:value={typed} oninput={() => (problem = null)} placeholder="wabi.example.org" inputmode="url" enterkeyhint="go" autocomplete="url" autocapitalize="none" spellcheck="false" aria-invalid={!!problem || undefined} aria-describedby="address-foot" />
						<button class="w-btn w-btn--primary">{$_('opening_page.go')}</button>
					</div>
					<p class:w-field-foot={problem} id="address-foot">
						{#if problem}<span class="w-field-error" role="alert"><Icon name="alert" />{problem === 'here'
							? $_('opening_page.problem_here', { values: { example: `${location.host}/name` } })
							: $_('opening_page.problem_address', { values: { example: 'wabi.example.org' } })}</span>{/if}
					</p>
				</form>
				<button type="button" class="word" onclick={() => show('own')}>{$_('opening_page.no_address')}</button>
			</div>
		</div>
		<Story />
	</main>
</div>
<ItRuns />

<style>
	.scene {
		position: relative;
		isolation: isolate;
		overflow: hidden;
		padding-bottom: min(57vw, 330px);
		background: var(--sky);
	}
	.scene.known {
		min-height: min(103vw, 480px);
	}
	.scene :focus-visible {
		outline-color: var(--w-text);
	}
	.public-header {
		flex-direction: row;
		align-items: center;
		justify-content: flex-start;
		gap: 4px;
		width: auto;
		height: 56px;
		padding-block: 0;
		border: 0;
	}
	.public-home {
		margin-inline-end: auto;
		font-size: calc(20px * var(--w-fs));
	}
	.hold {
		display: grid;
		place-items: center;
		width: 44px;
		height: 44px;
		padding: 0;
		border: 0;
		border-radius: var(--radius-md);
		background: none;
		color: inherit;
		cursor: pointer;
	}
	.language {
		position: relative;
		display: flex;
		align-items: center;
		margin-inline-end: -4px;
	}
	/* Without the browser's own box: that one is grey in some. */
	.language select {
		appearance: none;
		min-height: 44px;
		padding: 0 26px 0 6px;
		border: 0;
		border-radius: var(--radius-md);
		background: none;
		color: inherit;
		font: 500 calc(16px * var(--w-fs)) / 1.5 var(--w-sans);
		cursor: pointer;
	}
	.language > :global(svg) {
		position: absolute;
		right: 4px;
		pointer-events: none;
	}
	/* Some browsers paint the open list in the colours of its lines. */
	.language option {
		background: var(--w-bg);
		color: var(--w-text);
	}
	.say {
		padding-top: 10px;
	}
	/* The lines beside the moon are shorter. */
	@media (max-width: 759px) {
		.say::before {
			content: '';
			float: right;
			width: calc(min(22vw, 88px) + 8px);
			height: 90px;
		}
		.say h1 {
			text-wrap: wrap;
		}
		.scene.many {
			min-height: 0;
			padding-bottom: 104px;
		}
		.many .say::before {
			display: none;
		}
	}
	.say p {
		max-width: 31em;
		margin-top: 12px;
		line-height: 1.53;
	}

	main {
		outline: none;
	}
	.arrive {
		padding-block: 6px 20px;
	}
	.ask h2 {
		margin-bottom: 6px;
		font-size: calc(26px * var(--w-fs));
	}
	.row {
		display: flex;
		gap: 8px;
	}
	.row .w-field {
		flex: 1;
		min-width: 0;
		min-height: 48px;
		padding-inline: 14px;
		font-size: calc(16px * var(--w-fs));
	}
	.row .w-btn {
		min-height: 48px;
		padding-inline: 18px;
		font-size: calc(16px * var(--w-fs));
	}

	nav {
		margin-bottom: 14px;
	}
	nav h2 {
		margin-bottom: 2px;
		font-size: calc(19px * var(--w-fs));
		line-height: 1.5;
	}
	.places li {
		border-top: var(--w-bw, 1px) solid var(--w-line);
	}
	.places li:last-child {
		border-bottom: var(--w-bw, 1px) solid var(--w-line);
	}
	.places a {
		display: flex;
		align-items: center;
		gap: 14px;
		min-height: 58px;
		padding-block: 5px;
		color: var(--w-text);
		text-decoration: none;
	}
	.places a > :global(svg:last-child) {
		flex: none;
		color: var(--w-mute);
	}
	.face {
		display: grid;
		flex: none;
		place-items: center;
		width: 44px;
		height: 40px;
		border-radius: 3px;
		background: linear-gradient(to top, var(--hill-b) 24%, var(--sky) 0);
		object-fit: cover;
		font: var(--w-t-subhead);
	}
	img.face {
		width: 40px;
		margin-inline: 2px;
		border-radius: 8px;
		background: none;
	}
	.words {
		flex: 1;
		min-width: 0;
	}
	.name,
	.address {
		display: block;
		overflow-wrap: anywhere;
	}
	/* Only a name is cut off. The end of an address tells two places on one server apart. */
	.name {
		display: -webkit-box;
		overflow: hidden;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		font: 600 calc(17px * var(--w-fs)) / 1.3 var(--w-serif);
	}
	.address {
		color: var(--w-mute);
		font: 400 calc(13px * var(--w-fs)) / 1.4 var(--w-mono);
	}
	:global(:root[data-script='thai']) .name {
		line-height: 1.55;
	}
	@media (hover: hover) {
		.places a:hover .name {
			text-decoration: underline;
			text-decoration-thickness: 1px;
			text-underline-offset: 4px;
		}
	}
	.many .places a {
		min-height: 52px;
	}

	/* A small phone: the field still stands on the first screen, also where the words are longer. */
	@media (max-width: 759px) and (max-height: 700px) {
		.scene:not(.known) {
			padding-bottom: 46vw;
		}
		.say p {
			font-size: calc(16px * var(--w-fs));
			line-height: 1.5;
		}
	}

	@media (min-width: 760px) {
		.public-header {
			height: 72px;
		}
		.say {
			padding-top: 30px;
		}
		/* It ends beside the moon (Hill.svelte), also in letters that run wide. */
		.say h1 {
			max-width: calc(93vw - 164px - var(--pad));
		}
		.say p {
			margin-top: 16px;
			line-height: 1.6;
		}
		.scene.known {
			min-height: 540px;
		}
		.arrive {
			padding-block: 14px 32px;
		}
		.ask {
			max-width: 620px;
		}
	}
	/* Two columns where a name has the room for it: in between, the field stands beside the list. */
	@media (min-width: 760px) and (max-width: 900px), (min-width: 1180px) {
		.many .places {
			display: grid;
			grid-template-columns: repeat(2, minmax(0, 1fr));
			column-gap: 40px;
		}
		.many .places li:nth-last-child(2) {
			border-bottom: var(--w-bw, 1px) solid var(--w-line);
		}
	}
	@media (min-width: 901px) {
		.arrive.known {
			display: grid;
			grid-template-columns: minmax(0, 1fr) minmax(0, 420px);
			column-gap: 72px;
		}
		.known .ask {
			padding-top: 26px;
		}
	}
	@media (min-width: 1180px) {
		.scene {
			min-height: clamp(456px, 100svh - 176px, 620px);
			padding-bottom: 170px;
		}
		.say {
			padding-top: 52px;
		}
		.say h1 {
			max-width: calc(min(64vw + 250px, 100vw - 230px) - var(--out));
		}
		.say p {
			max-width: 520px;
			font-size: calc(19px * var(--w-fs));
		}
		.scene.known {
			min-height: 510px;
		}
		.arrive {
			padding-block: 22px 40px;
		}
		/* A stranger has the whole width: the question, the field and the way to a place of one's own stand in one line. */
		.arrive:not(.known) .ask {
			display: grid;
			grid-template-columns: max-content minmax(0, 640px) minmax(max-content, 1fr);
			align-items: end;
			column-gap: 32px;
			max-width: none;
		}
		.arrive:not(.known) h2 {
			margin: 0;
			font-size: calc(40px * var(--w-fs));
			line-height: calc(48px * var(--w-fs));
		}
		.arrive:not(.known) form {
			position: relative;
		}
		.arrive:not(.known) #address-foot {
			position: absolute;
			top: 100%;
		}
		.arrive:not(.known) .word {
			justify-self: end;
			min-height: 48px;
		}
	}
	/* A laptop with little height: the field still stands on the first screen. */
	@media (min-width: 1180px) and (max-height: 800px) {
		.say {
			padding-top: 8px;
		}
		.scene {
			padding-bottom: 92px;
		}
		.scene.known {
			min-height: 372px;
		}
		.arrive {
			padding-top: 12px;
		}
	}
	/* The same on a tablet that lies on its side, and in half a window. */
	@media (min-width: 760px) and (max-width: 1179px) and (max-height: 800px) {
		.opening {
			--h1: 4.7vw;
		}
		.say {
			padding-top: 8px;
		}
		.say h1 {
			max-width: calc(100vw - 2 * var(--pad) - 118px);
		}
		.say p {
			max-width: 26em;
			margin-top: 12px;
		}
		.scene {
			min-height: clamp(392px, 100svh - 204px, 560px);
			padding-bottom: 150px;
		}
		.scene.known {
			min-height: 372px;
		}
	}
	/* As high as the hill in it, which grows with the window. */
	@media (min-width: 1900px) and (min-height: 801px) {
		.scene {
			min-height: max(740px, 24vw);
		}
		.scene.known {
			min-height: max(510px, 20vw);
		}
	}
	/* A phone on its side, or a page that somebody has enlarged: the way in comes before the hill. */
	@media (max-height: 520px) and (max-width: 1179px) {
		.public-header {
			height: 52px;
		}
		.say {
			padding-top: 0;
		}
		.say p {
			max-width: 23em;
		}
		.scene:not(.known),
		.scene.known {
			min-height: 0;
			/* In a narrow one the words reach over to the houses, so those stand lower. */
			padding-bottom: max(64px, 156px - 10vw);
		}
		.say::before {
			display: none;
		}
		.opening {
			--h1: 32px;
		}
	}
	/* Here the small house begins under the end of the second line. */
	@media (max-height: 520px) and (min-width: 680px) and (max-width: 759px) {
		.scene:not(.known) {
			padding-bottom: 94px;
		}
	}
</style>
