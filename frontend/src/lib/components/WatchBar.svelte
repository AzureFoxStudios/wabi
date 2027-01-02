<!--
	The one bar below the video: the position over the whole width, under it the buttons. YouTube's
	own are off, and nothing of ours may lie over its picture.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { clockText, type WatchRoom } from '$lib/watchClock';
	import type { MenuEntry } from './context-menu/ContextMenu.svelte';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';

	interface Props {
		room: WatchRoom;
		/** Everybody's second. */
		at: number;
		duration: number;
		live: boolean;
		/** Presses are done at once, or asked of the others. */
		mayPress: boolean;
		/** There is a player here, so there is sound, subtitles and a picture to enlarge. */
		plays: boolean;
		volume: number;
		muted: boolean;
		subtitles: boolean;
		/** Null where the browser has no full screen for a page (iPhone). */
		full: boolean | null;
		menu: MenuEntry[];
		onpress: (action: 'play' | 'pause' | 'skip') => void;
		onseek: (seconds: number) => void;
		onvolume: (volume: number) => void;
		onsubtitles: () => void;
		onfull: () => void;
		onbeside?: () => void;
	}
	let { room, at, duration, live, mayPress, plays, volume, muted, subtitles, full, menu, onpress, onseek, onvolume, onsubtitles, onfull, onbeside }: Props = $props();

	/**
	 * Where the hand holds the line. The room hears of it once, when it is let go: pulled there and back
	 * again it gets no `change` from the browser, so `pointerup` ends it too, and whichever comes first empties this.
	 */
	let held = $state<number | null>(null);
	let keys: ReturnType<typeof setTimeout> | undefined;
	const shown = $derived(Math.min(held ?? at, duration || Infinity));
	const silent = $derived(muted || volume === 0);
	/** An iPhone's volume belongs to its buttons: a page can only turn the sound off. */
	const ownVolume = typeof navigator !== 'undefined' && /iP(hone|ad|od)/.test(navigator.userAgent);
	let before = 80;

	function letGo(): void {
		clearTimeout(keys);
		if (held !== null) onseek(held);
		held = null;
	}

	/** The finger went on to scroll the page: no jump, unless the browser still says the line was let go. */
	function dropped(): void {
		clearTimeout(keys);
		keys = setTimeout(() => (held = null), 300);
	}

	function onKey(event: KeyboardEvent): void {
		const step = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5, PageDown: -60, PageUp: 60 }[event.key];
		if (step === undefined) return;
		event.preventDefault();
		held = Math.min(duration, Math.max(0, (held ?? at) + step));
		// Several presses are one jump.
		clearTimeout(keys);
		keys = setTimeout(letGo, 500);
	}

	function toggleSound(): void {
		if (silent) return onvolume(volume || before);
		before = volume;
		onvolume(0);
	}

	$effect(() => () => clearTimeout(keys));
</script>

<div class="watch-bar">
	{#if live}
		<p class="watch-bar__live"><span class="w-dot w-dot--danger" aria-hidden="true"></span>{$_('watch.live_stream')}</p>
	{:else}
		<input
			type="range"
			class="w-range watch-bar__line"
			class:watch-bar__line--fixed={!mayPress}
			min="0"
			max={Math.max(1, Math.floor(duration))}
			step="1"
			value={duration ? Math.floor(shown) : 0}
			disabled={!mayPress || !duration}
			style:--w-range-fill="{duration ? (shown / duration) * 100 : 0}%"
			aria-label={$_('watch.position')}
			aria-valuetext={$_('watch.position_of', { values: { at: clockText(shown), all: clockText(duration) } })}
			oninput={(event) => (held = Number(event.currentTarget.value))}
			onchange={letGo}
			onpointerup={letGo}
			onpointercancel={dropped}
			onkeydown={onKey}
		/>
	{/if}
	<div class="watch-bar__keys">
		<button type="button" class="w-ibtn" disabled={!mayPress} aria-label={room.playing ? $_('watch.pause') : $_('watch.play')} title={room.playing ? $_('watch.pause') : $_('watch.play')} onclick={() => onpress(room.playing ? 'pause' : 'play')}>
			<Icon name={room.playing ? 'pause' : 'play'} />
		</button>
		<button type="button" class="w-ibtn" disabled={!mayPress} aria-label={$_('watch.skip')} title={$_('watch.skip')} onclick={() => onpress('skip')}><Icon name="skip" /></button>
		{#if plays}
			<button type="button" class="w-ibtn" aria-pressed={silent} aria-label={silent ? $_('watch.sound_on') : $_('watch.sound_off')} title={silent ? $_('watch.sound_on') : $_('watch.sound_off')} onclick={toggleSound}>
				<Icon name={silent ? 'speakerOff' : 'speaker'} />
			</button>
			{#if !ownVolume}
				<input
					type="range"
					class="w-range watch-bar__volume"
					min="0"
					max="100"
					value={muted ? 0 : volume}
					style:--w-range-fill="{muted ? 0 : volume}%"
					aria-label={$_('watch.volume')}
					aria-valuetext="{muted ? 0 : volume}%"
					oninput={(event) => onvolume(Number(event.currentTarget.value))}
				/>
			{/if}
		{/if}
		{#if !live}
			<span class="watch-bar__time" aria-hidden="true">{clockText(shown)}{#if duration}<span class="watch-bar__all">&nbsp;/ {clockText(duration)}</span>{/if}</span>
		{/if}
		<span class="watch-bar__gap"></span>
		{#if plays}
			<button type="button" class="w-ibtn" aria-pressed={subtitles} aria-label={$_('watch.subtitles')} title={$_('watch.subtitles')} onclick={onsubtitles}><Icon name="subtitles" /></button>
			{#if full !== null}
				<button type="button" class="w-ibtn" aria-label={full ? $_('watch.fullscreen_end') : $_('watch.fullscreen')} title={full ? $_('watch.fullscreen_end') : $_('watch.fullscreen')} onclick={onfull}><Icon name={full ? 'fullscreenExit' : 'fullscreen'} /></button>
			{/if}
		{/if}
		{#if onbeside}
			<button type="button" class="w-btn w-btn--sm w-btn--quiet watch-bar__beside" title={$_('watch.beside')} onclick={onbeside}><Icon name="sidebarRight" /><span>{$_('watch.beside')}</span></button>
		{/if}
		<Menu items={menu} label={$_('watch.more')} triggerLabel={$_('watch.more')} title={$_('watch.more')} align="end"><Icon name="more" /></Menu>
	</div>
</div>
