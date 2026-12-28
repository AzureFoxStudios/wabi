<!--
	The preview in Settings: the real animation on a picture drawn here, over and over. Nothing is
	sent. It runs only while it can be seen, and can be paused.
-->
<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import Icon from '../components/ui/Icon.svelte';
	import Segmented from '../components/ui/Segmented.svelte';
	import { calmArrival } from './calm';
	import type { PictureKind } from './kinds';
	import type { Pixels } from './paint';
	import { samplePicture } from './samplePicture';
	import { pixelsAreHonest } from './source';
	import { canvasSize, Tile } from './tile';
	import './arrival.css';

	interface Props { kind: PictureKind; hint: string }
	let { kind, hint }: Props = $props();

	/** An upload as it is reported: when (ms), and percent sent by then. A large file comes in steps of 1 MiB. */
	const REPORTS = {
		large: [[0, 0], [700, 17], [1500, 33], [2150, 50], [3000, 67], [3700, 83], [4450, 100]],
		small: [[0, 0], [90, 100]]
	} as const;
	/** After the last report the message is handed over, the picture finishes, and stays a moment. */
	const HANDED_OVER_MS = 120, REST_MS = 2100;

	let size: keyof typeof REPORTS = $state('large');
	let canvas: HTMLCanvasElement | null = $state(null);
	let stage: HTMLElement | null = $state(null);
	let picture: Pixels | null = $state.raw(null);
	let percent = $state(0);
	let paused = $state(false);
	let seen = $state(false);
	let awake = $state(true);
	let tile: Tile | null = null;
	const playing = $derived(seen && awake && !paused && !$calmArrival);

	onMount(() => {
		if (canvas && pixelsAreHonest()) {
			const wanted = canvasSize(canvas.clientWidth, canvas.clientHeight, window.devicePixelRatio || 1);
			picture = samplePicture(wanted.width, wanted.height);
		}
		const watch = new IntersectionObserver((entries) => { seen = entries.some((entry) => entry.isIntersecting); });
		if (stage) watch.observe(stage);
		const wake = () => { awake = !document.hidden; };
		document.addEventListener('visibilitychange', wake);
		return () => { watch.disconnect(); document.removeEventListener('visibilitychange', wake); tile?.close(); };
	});

	/** The next one draws over what is there, so nothing blinks in between. */
	function fresh(target: HTMLCanvasElement, still = false): Tile {
		tile?.close(true);
		return (tile = new Tile(target, still));
	}

	// One upload after another. A new kind or size ends the one that runs; a pause leaves its picture.
	$effect(() => {
		const [look, file, target, how] = [kind, picture, canvas, size];
		if (!target) return;
		if (!playing) {
			if (!$calmArrival) return;
			percent = 60;
			if (file) void fresh(target, true).show(file, 'flood');
			return;
		}
		let timers: ReturnType<typeof setTimeout>[] = [];
		let over = false;
		const play = async () => {
			percent = 0;
			const now = file ? fresh(target) : null;
			if (now && file && !(await now.show(file, look))) return;
			if (over) return;
			const reports = REPORTS[how], end = reports[reports.length - 1][0] + HANDED_OVER_MS;
			timers = reports.map(([at, sent]) => setTimeout(() => { percent = sent; now?.follow({ share: sent / 100, past: false }); }, at));
			timers.push(setTimeout(() => now?.arrive(0, () => {}), end), setTimeout(() => void play(), end + REST_MS));
		};
		untrack(() => void play());
		return () => { over = true; for (const timer of timers) clearTimeout(timer); };
	});
</script>

<div class="preview">
	<div class="stage" aria-hidden="true" bind:this={stage}>
		<span class="upload-arrival__tile picture">
			<canvas class="upload-arrival__picture upload-arrival__picture--there" bind:this={canvas}></canvas>
		</span>
		<span class="words"><span>{$_('chat.upload.uploading')}</span><span class="count">{percent}%</span></span>
		{#if $calmArrival}<span class="line"><span style:width={`${percent}%`}></span></span>{/if}
	</div>
	<div class="side">
		<p class="w-srow__hint">{hint}</p>
		{#if $calmArrival}
			<p class="w-srow__hint">{$_('upload_arrival.still')}</p>
		{:else}
			<div class="keys">
				<Segmented label={$_('upload_arrival.size')} options={[{ value: 'large', label: $_('upload_arrival.large') }, { value: 'small', label: $_('upload_arrival.small') }]} bind:value={size} />
				<button type="button" class="w-ibtn" aria-label={paused ? $_('upload_arrival.play') : $_('upload_arrival.pause')} title={paused ? $_('upload_arrival.play') : $_('upload_arrival.pause')} onclick={() => (paused = !paused)}><Icon name={paused ? 'play' : 'pause'} /></button>
			</div>
		{/if}
	</div>
</div>

<style>
	.preview {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		gap: 16px 24px;
	}
	.stage {
		display: grid;
		flex: 1 1 260px;
		gap: 8px;
		min-width: 0;
		max-width: 320px;
	}
	.picture {
		display: block;
		width: 100%;
		height: auto;
		aspect-ratio: 8 / 5;
		animation: none;
	}
	.words {
		display: flex;
		justify-content: space-between;
		gap: 12px;
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.count {
		color: var(--w-faint);
		font: var(--w-t-micro);
		font-feature-settings: 'tnum';
	}
	.line {
		display: block;
		height: 2px;
		overflow: hidden;
		border-radius: var(--w-pill);
		background: var(--w-line);
	}
	.line > span {
		display: block;
		height: 100%;
		background: var(--w-accent);
	}
	.side {
		display: grid;
		flex: 1 1 220px;
		gap: 12px;
		min-width: 0;
	}
	.keys {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
</style>
