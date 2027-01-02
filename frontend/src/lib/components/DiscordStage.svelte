<!--
	The place where the app lays Discord's own page: from the rail to the dock, over Wabi's channel list
	and stage. Wabi stays laid out underneath, so going back moves nothing. A call keeps its bar below.
	What is drawn here is seen only while Discord is not up yet, or when it has trouble.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { hostCommand, type HostStatus } from '$lib/desktopHosting';
	import { coverPage } from '$lib/effects/presence';
	import { discordEngine, discordNews, hideDiscord, placeDiscord, rememberEngine, showDiscord, startAgainForDiscord, toldAboutEngine, tryDiscordAgain, type DiscordPlace } from '$lib/discord/discordPage';
	import { whatCovers, type Box } from '$lib/discord/whatCovers';

	/** The parts of Wabi it stands over. */
	let { list, stack }: { list: HTMLElement | null; stack: HTMLElement | null } = $props();
	let stage = $state<HTMLElement | null>(null);
	let missing = $state(false);
	const trouble = $derived(missing ? 'stopped' : $discordNews.trouble);
	const up = $derived($discordNews.ready && !trouble);
	/** Before the first time, when it would be the weaker engine: why, and what can be done. */
	let asks = $state(!toldAboutEngine($discordEngine));
	let starting = $state(false);
	let noStart = $state(false);
	/** A community that runs in this app closes with it. */
	let hosts = $state(false);

	function openAnyway(): void {
		rememberEngine($discordEngine);
		asks = false;
		look();
	}
	async function startAgain(): Promise<void> {
		starting = true;
		noStart = false;
		try {
			await startAgainForDiscord(true);
		} catch (error) {
			console.warn('[discord] Wabi did not start again', error);
			noStart = true;
			starting = false;
		}
	}

	function room(): Box | null {
		const main = stack?.getBoundingClientRect();
		if (!main?.width) return null;
		const column = list?.getBoundingClientRect();
		// On a narrow window the list is a drawer that lies over the stage or outside of the window.
		const beside = column && column.width > 0 && column.left > -2 && column.right < window.innerWidth + 2 && (Math.abs(column.right - main.left) < 2 || Math.abs(column.left - main.right) < 2) ? column : main;
		const left = Math.min(main.left, beside.left);
		const right = Math.max(main.right, beside.right);
		const bar = stack?.querySelector(':scope > .docked-bar')?.getBoundingClientRect();
		const bottom = bar?.height ? Math.min(main.bottom, bar.top) : main.bottom;
		return [left, main.top, right - left, bottom - main.top];
	}

	let sent = '';
	let opened = false;
	let ground = '';
	let busy = false;
	/** Says whether anything was different. */
	async function lay(): Promise<boolean> {
		const box = room();
		if (!box || !stage || busy) return busy;
		const home = stage.offsetParent?.getBoundingClientRect();
		const [left, top, width, height] = box;
		stage.style.left = `${left - (home?.left ?? 0)}px`;
		stage.style.top = `${top - (home?.top ?? 0)}px`;
		stage.style.width = `${width}px`;
		stage.style.height = `${height}px`;
		if (asks) return false;
		// Not while it is the other ground that paints it afresh (data-fresh): that is no change.
		if (!stage.hasAttribute('data-fresh')) ground = getComputedStyle(stage).backgroundColor;
		// Until something of Discord is there, all of the place is ours.
		const { cuts, dim } = up ? whatCovers(stage, box) : { cuts: [box], dim: 0 };
		const place: DiscordPlace = { left, top, width, height, pageWidth: window.innerWidth, cuts, dim, ground };
		const now = JSON.stringify(place);
		if (now === sent) return false;
		busy = true;
		try {
			if (opened) await placeDiscord(place);
			else await showDiscord(place);
			// Somebody went back to Wabi while the app was still opening it.
			if (gone) hideDiscord();
			opened = true;
			missing = false;
			sent = now;
		} catch (error) {
			console.warn('[discord] its page did not open', error);
			missing = true;
		} finally {
			busy = false;
		}
		return true;
	}

	/**
	 * Looks again for a moment after anything moved: menus and dialogs arrive in steps. While what it finds goes on
	 * changing it follows closely; otherwise the gaps grow, so a page that is never quite still costs next to nothing.
	 */
	const CLOSE = 40;
	const FAR = 640;
	let until = 0;
	let gap = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let looking = false;
	let shifted = false;
	let gone = false;
	function look(atOnce = true): void {
		if (gone) return;
		until = performance.now() + 600;
		if (atOnce) gap = 0;
		if (looking || (timer && !atOnce)) return;
		clearTimeout(timer);
		timer = setTimeout(step, gap);
	}
	async function step(): Promise<void> {
		timer = undefined;
		looking = true;
		const last = gap;
		gap = -1;
		const moved = !missing && !gone && (await lay());
		looking = false;
		// 0 again: something new came up meanwhile.
		gap = moved || gap === 0 ? CLOSE : Math.min(Math.max(last * 2, CLOSE), FAR);
		if (gone) return;
		if (moved) shifted = true;
		if (performance.now() < until) timer = setTimeout(step, gap);
		else {
			gap = 0;
			// WebKitGTK leaves the last lines of something that slid in unpainted. A new ground paints all of it again.
			if (shifted && stage) stage.toggleAttribute('data-fresh');
			shifted = false;
		}
	}
	/** What is hidden, and what lets every press through, is decoration and covers nothing. */
	function mayCover({ target, type }: MutationRecord): boolean {
		if (target === stage) return false;
		if (type !== 'attributes' || !(target instanceof HTMLElement)) return true;
		const { visibility, pointerEvents } = getComputedStyle(target);
		return visibility !== 'hidden' && pointerEvents !== 'none';
	}

	$effect(() => {
		void up;
		look();
	});

	onMount(() => {
		coverPage(true);
		if (asks && $discordEngine !== 'forbidden') void hostCommand<HostStatus>('host_status').then((host) => (hosts = host.running), () => {});
		const changes = new MutationObserver((list) => {
			const seen = list.filter(mayCover);
			if (seen.length) look(seen.some((change) => change.type === 'childList' || /^(open|hidden|popover)$/.test(change.attributeName ?? '')));
		});
		changes.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'open', 'hidden', 'popover'] });
		const sizes = new ResizeObserver(() => look());
		for (const part of [list, stack]) if (part) sizes.observe(part);
		const moved = ['resize', 'transitionend', 'animationend', 'scroll'] as const;
		const again = () => look();
		for (const kind of moved) window.addEventListener(kind, again, true);
		return () => {
			changes.disconnect();
			sizes.disconnect();
			for (const kind of moved) window.removeEventListener(kind, again, true);
			clearTimeout(timer);
			coverPage(false);
			gone = true;
			hideDiscord();
		};
	});

	function again(): void {
		if (missing) {
			missing = false;
			look();
		} else void tryDiscordAgain();
	}
</script>

<section class="discord-stage" aria-label="Discord" bind:this={stage}>
	{#if asks}
		<p class="why">{$_($discordEngine === 'forbidden' ? 'discord_page.forbidden' : 'discord_page.better')}</p>
		{#if hosts}<p class="why">{$_('discord_page.better_host')}</p>{/if}
		{#if noStart}<p role="alert">{$_('discord_page.no_restart')}</p>{/if}
		<div class="ways">
			{#if $discordEngine !== 'forbidden'}
				<button type="button" class="w-btn w-btn--primary" disabled={starting} onclick={startAgain}>{$_('discord_page.restart')}</button>
			{/if}
			<button type="button" class="w-btn" disabled={starting} onclick={openAnyway}>{$_($discordEngine === 'forbidden' ? 'discord_page.open' : 'discord_page.simple')}</button>
		</div>
	{:else if trouble}
		<p>{$_(trouble === 'line' ? 'discord_page.no_answer' : 'discord_page.stopped')}</p>
		<button type="button" class="w-btn" onclick={again}>{$_('discord_page.again')}</button>
	{:else if !up}
		<span class="w-loadline" role="progressbar" aria-label={$_('discord_page.opening')}></span>
		{#if $discordNews.fetching === null}
			<p>{$_('discord_page.opening')}</p>
		{:else}
			<p>{$_('discord_page.fetching', { values: { part: $discordNews.fetching } })}</p>
		{/if}
	{/if}
</section>

<style>
	.discord-stage {
		position: absolute;
		z-index: 3;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 16px;
		overflow: hidden;
		background: var(--w-bg);
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.discord-stage[data-fresh] {
		background: color-mix(in srgb, var(--w-bg) 99%, var(--w-mute));
	}
	.discord-stage > .w-loadline {
		position: absolute;
		inset: 0 0 auto;
	}
	p {
		margin: 0;
	}
	.why {
		max-width: 46ch;
		padding: 0 20px;
		text-align: center;
		text-wrap: pretty;
	}
	.ways {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 10px;
	}
</style>
