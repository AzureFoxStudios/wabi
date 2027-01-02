<!--
	The place where the app lays Discord's own page: from the rail to the dock, over Wabi's channel list
	and stage. Wabi stays laid out underneath, so going back moves nothing. A call keeps its bar below.
	What is drawn here is seen only while Discord is not up yet, or when it has trouble.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { discordNews, hideDiscord, placeDiscord, showDiscord, tryDiscordAgain, type DiscordPlace } from '$lib/discord/discordPage';
	import { whatCovers, type Box } from '$lib/discord/whatCovers';

	/** The parts of Wabi it stands over. */
	let { list, stack }: { list: HTMLElement | null; stack: HTMLElement | null } = $props();
	let stage = $state<HTMLElement | null>(null);
	let missing = $state(false);
	const trouble = $derived(missing ? 'stopped' : $discordNews.trouble);
	const up = $derived($discordNews.ready && !trouble);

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
	let busy = false;
	async function lay(): Promise<void> {
		const box = room();
		if (!box || !stage || busy) return;
		const home = stage.offsetParent?.getBoundingClientRect();
		const [left, top, width, height] = box;
		stage.style.left = `${left - (home?.left ?? 0)}px`;
		stage.style.top = `${top - (home?.top ?? 0)}px`;
		stage.style.width = `${width}px`;
		stage.style.height = `${height}px`;
		// Until something of Discord is there, all of the place is ours.
		const { cuts, dim } = up ? whatCovers(stage, box) : { cuts: [box], dim: 0 };
		const place: DiscordPlace = { left, top, width, height, pageWidth: window.innerWidth, cuts, dim };
		const now = JSON.stringify(place);
		if (now === sent) return;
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
	}

	/** Looks again for a moment after anything moved: menus and dialogs arrive in steps. */
	let until = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let gone = false;
	function look(): void {
		if (gone) return;
		until = performance.now() + 600;
		timer ??= setTimeout(step);
	}
	async function step(): Promise<void> {
		if (!missing && !gone) await lay();
		timer = !gone && performance.now() < until ? setTimeout(step, 40) : undefined;
	}

	$effect(() => {
		void up;
		look();
	});

	onMount(() => {
		const changes = new MutationObserver((list) => { if (list.some((change) => change.target !== stage)) look(); });
		changes.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'open', 'hidden', 'popover'] });
		const sizes = new ResizeObserver(look);
		for (const part of [list, stack]) if (part) sizes.observe(part);
		const moved = ['resize', 'transitionend', 'animationend', 'scroll'] as const;
		for (const kind of moved) window.addEventListener(kind, look, true);
		return () => {
			changes.disconnect();
			sizes.disconnect();
			for (const kind of moved) window.removeEventListener(kind, look, true);
			clearTimeout(timer);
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
	{#if trouble}
		<p>{$_(trouble === 'line' ? 'discord_page.no_answer' : 'discord_page.stopped')}</p>
		<button type="button" class="w-btn" onclick={again}>{$_('discord_page.again')}</button>
	{:else if !up}
		<span class="w-loadline" role="progressbar" aria-label={$_('discord_page.opening')}></span>
		<p>{$_('discord_page.opening')}</p>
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
	.discord-stage > .w-loadline {
		position: absolute;
		inset: 0 0 auto;
	}
	p {
		margin: 0;
	}
</style>
