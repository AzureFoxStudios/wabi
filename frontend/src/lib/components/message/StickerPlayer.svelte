<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { bundledSticker } from '$lib/stickers/catalog';
	import { readAsset } from '$lib/stickers/assets';
	import { inspectUpload, localImage } from '$lib/stickers/images';
	import type { WebpAnimation } from '$lib/stickers/webp';
	import { automaticMotion, expressionScope, playback } from '$lib/stickers/preferences';
	import { firstArrival } from '$lib/stickers/arrivals';
	import { prepareSound } from '$lib/stickers/sound';
	import { pageVisible, watchVisibility } from '$lib/stickers/visibility';
	import Icon from '../ui/Icon.svelte';

	// MessageContent keys this component by the message and its asset, including after reconciliation.
	let { name, address, spoiled, timestamp, messageKey }: {
		name?: string; address: string; spoiled: boolean; timestamp: number; messageKey: string;
	} = $props();
	const item = untrack(() => bundledSticker(name, address));
	const upload = untrack(() => item ? undefined : localImage(address));
	const title = $derived(item?.displayName || name?.replaceAll('_', ' ') || $_('message_content.emoji_alt'));
	let inView = $state(false);
	let revealed = $state(false);
	let expanded = $state(false);
	let dialog = $state<HTMLDialogElement>();
	let expandButton = $state<HTMLButtonElement>();
	let preview = $state<string>();
	let movie = $state.raw<Blob>();
	let animation = $state.raw<WebpAnimation>();
	const cueSource = $derived(item?.track ? item : animation?.track);
	const finiteMs = $derived(item?.motion === 'once' ? item.durationMs
		: animation && animation.loops > 0 ? animation.loops * animation.durationMs : 0);
	let activeUrl = $state<string>();
	let loading = $state(false);
	let ready = $state(!upload);
	let soundFailed = $state(false);
	let failed = $state(false);
	let played = false;
	let stopped = false;
	let request: AbortController | undefined;
	let finishTimer: ReturnType<typeof setTimeout> | undefined;
	const visible = $derived((inView || expanded) && $pageVisible && (!spoiled || revealed));
	const animated = $derived(item ? item.motion !== 'still' : Boolean(movie));
	const poster = $derived(item?.poster ?? preview ?? (ready ? address : undefined));

	function reveal(node: HTMLButtonElement) {
		// The message list owns reveal-all and capture-phase spoiler clicks.
		const update = () => { revealed = node.classList.contains('revealed'); };
		const observer = new MutationObserver(update);
		observer.observe(node, { attributeFilter: ['class'] });
		update();
		return () => observer.disconnect();
	}

	$effect(() => {
		if (!visible || !upload) return;
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 12000);
		let alive = true;
		let still: string | undefined;
		void inspectUpload(upload, controller.signal).then(data => {
			if (!alive) return;
			if (data) {
				still = URL.createObjectURL(data.still);
				preview = still;
				movie = data.movie;
				animation = data.animation;
			}
			ready = true;
		}).catch(() => {
			// Never fall through to an unpaused animated image in a still-only view.
			if (alive) { ready = true; failed = true; }
		}).finally(() => clearTimeout(timeout));
		return () => {
			alive = false;
			controller.abort();
			clearTimeout(timeout);
			if (still) URL.revokeObjectURL(still);
			preview = movie = animation = undefined;
			ready = failed = false;
		};
	});

	function stop() {
		clearTimeout(finishTimer);
		request?.abort();
		request = undefined;
		if (activeUrl) URL.revokeObjectURL(activeUrl);
		activeUrl = undefined;
		loading = false;
	}

	function pause() {
		stopped = true;
		stop();
	}

	async function play(sound: boolean, manual: boolean) {
		if (manual) stopped = false;
		if (stopped) return;
		stop();
		if (!visible || !ready || !animated) return;
		const controller = new AbortController();
		request = controller;
		const { signal } = controller;
		soundFailed = failed = false;
		loading = true;
		const timeout = setTimeout(() => controller.abort(), 12000);
		try {
			const [picture, cue] = await Promise.all([
				movie ?? readAsset(item!.url, signal),
				sound && cueSource ? prepareSound(cueSource, signal, manual).catch(() => {
					if (manual && !signal.aborted) soundFailed = true;
				}) : undefined
			]);
			if (request !== controller || !visible) return;
			if (signal.aborted) { failed = true; return; }
			// A fresh object URL restarts native animated WebP, GIF and APNG playback.
			activeUrl = URL.createObjectURL(picture);
			played = true;
			try { if (cue) cue(); } catch { soundFailed = manual; }
			if (finiteMs > 0 && finiteMs <= 60000) finishTimer = setTimeout(stop, finiteMs);
		} catch {
			if (request === controller) failed = true;
		} finally {
			clearTimeout(timeout);
			if (request === controller) loading = false;
		}
	}

	$effect(() => {
		const auto = $automaticMotion;
		const available = visible && ready && animated;
		untrack(() => {
			if (!available || !auto) { stop(); return; }
			if (finiteMs && played) return;
			const fresh = item?.track && !played && firstArrival($expressionScope, messageKey, timestamp);
			void play(Boolean(fresh && $playback.sound), false);
		});
		return stop;
	});

	function expand() {
		expanded = true;
		dialog.showModal();
		if (animated && $automaticMotion && !stopped) void play(false, true);
	}

	function collapse() {
		stop();
		expanded = false;
		expandButton?.focus({ preventScroll: true });
		if ($automaticMotion && !finiteMs) void play(false, false);
	}
	onDestroy(stop);
</script>

{#snippet picture(wide: boolean)}
	{@const path = activeUrl ?? poster}
	{#if path && (!failed || item || preview)}
		<img class="emoji-large" class:wide alt={title} src={shownUrl(path)} decoding="async" referrerpolicy="no-referrer"
			onerror={() => { if (activeUrl) stop(); failed = true; }} />
	{:else}
		<span class="placeholder">{failed ? $_('expressions.unavailable') : $_('emoji_picker.loading')}</span>
	{/if}
{/snippet}

{#snippet buttons(wide: boolean)}
	<div class="tools">
		{#if animated}
			{#if activeUrl || loading}
				<button type="button" class="w-ibtn" aria-label={$_('expressions.stop')} title={$_('expressions.stop')} onclick={pause}>
					<Icon name="pause" size={16} />
				</button>
			{/if}
			<button type="button" class="w-ibtn" aria-label={$_('expressions.replay')} title={$_('expressions.replay')} onclick={() => play(false, true)}>
				<Icon name="refresh" size={16} />
			</button>
		{/if}
		{#if cueSource}
			<button type="button" class="w-ibtn" aria-label={$_('expressions.replay_sound')} title={$_('expressions.replay_sound')} onclick={() => play(true, true)}>
				<Icon name="speaker" size={16} />
			</button>
		{/if}
		{#if wide}
			<button type="button" class="w-ibtn" aria-label={$_('common.close')} onclick={() => dialog.close()}><Icon name="x" /></button>
		{:else}
			<button bind:this={expandButton} type="button" class="w-ibtn" aria-label={$_('expressions.expand')} title={$_('expressions.expand')} onclick={expand}>
				<Icon name="expand" size={16} />
			</button>
		{/if}
	</div>
	{#if soundFailed || failed}
		<span class="problem" role="status">{$_(soundFailed ? 'expressions.sound_failed' : 'expressions.unavailable')}</span>
	{/if}
{/snippet}

<div class="sticker-player" data-playing={Boolean(activeUrl)} data-motion-kind={item?.motion ?? (animated ? 'upload' : 'still')}
	{@attach node => watchVisibility(node, value => inView = value)}>
	{#if spoiled}
		<button type="button" class="sticker-cover spoiler" data-spoiler="true" aria-label={$_('expressions.reveal')}
			{@attach reveal} onclick={(event) => event.currentTarget.classList.add('revealed')}>{$_('expressions.reveal')}</button>
	{/if}
	{#if !spoiled || revealed}
		<div class="stage">
			{#if !expanded && inView}{@render picture(false)}{/if}
		</div>
		{@render buttons(false)}
		<dialog bind:this={dialog} class="sticker-popup" aria-label={title} onclose={collapse}>
			{#if expanded}
				{@render picture(true)}
				{@render buttons(true)}
			{/if}
		</dialog>
	{/if}
</div>

<style>
	.sticker-player {
		display: inline-flex;
		flex-direction: column;
		align-items: center;
		max-width: 100%;
		vertical-align: top;
		gap: 2px;
	}
	.stage, .sticker-cover {
		display: grid;
		place-items: center;
		width: min(184px, 55vw);
		max-width: 100%;
		aspect-ratio: 1;
	}
	.sticker-cover.spoiler {
		border: 0;
		border-radius: var(--radius-md);
		color: var(--w-mute);
		background: var(--w-sink);
		font: var(--w-t-ui);
		cursor: pointer;
	}
	.sticker-cover:global(.revealed) { display: none; }
	.sticker-player .emoji-large {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: contain;
		max-height: 100%;
		max-width: 100%;
	}
	.tools {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 2px;
		border-radius: var(--radius-md);
	}
	.tools .w-ibtn { width: 32px; height: 32px; color: var(--w-mute); }
	.tools .w-ibtn:is(:hover, :focus-visible) { background: var(--w-raise); color: var(--w-text); }
	.sticker-popup {
		margin: auto;
		background: transparent;
		color: var(--w-text);
		border: 0;
		padding: 12px;
		max-width: 100vw;
		max-height: 100dvh;
		overscroll-behavior: contain;
	}
	.sticker-popup[open] { display: grid; justify-items: center; gap: 14px; }
	.sticker-popup::backdrop { background: color-mix(in srgb, var(--w-bg) 88%, transparent); backdrop-filter: blur(8px); }
	.sticker-popup .tools { padding: 3px; background: var(--w-bg2); box-shadow: var(--w-shadow); }
	.sticker-player .emoji-large.wide { width: min(86vw, 72dvh, 800px); height: min(86vw, 72dvh, 800px); }
	.sticker-popup .w-ibtn { width: 44px; height: 44px; }
	.problem, .placeholder { max-width: 24ch; color: var(--w-mute); font: var(--w-t-small); text-align: center; }
	@media (pointer: coarse), (max-width: 599px) { .tools .w-ibtn { width: 44px; height: 44px; } }
</style>
