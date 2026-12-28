<!--
	The files that are going up, as pictures: each arrives as its own bytes do. It stands above the
	words, the percentage and Stop, which stay what they were; for assistive technology this is
	decoration, and the progressbar beside it says the rest.

	When the message is on its way (`landing`) the pictures finish on their own copies, then the row
	folds away. `box` is the composer's block around this row and the words: it keeps its height
	until then, so nothing jumps when the words leave first.
-->
<script lang="ts">
	import { onMount, tick, untrack } from 'svelte';
	import Icon from '../components/ui/Icon.svelte';
	import { fileExtLabel } from '../components/message/messageItemUtils';
	import type { ArrivalState } from './run';
	import { calmArrival } from './calm';
	import { aimOf, sentOf } from './pace';
	import { fitRow, type Row } from './row';
	import { openPicture, pixelsAreHonest, type Opened } from './source';
	import { breath, canvasSize, Tile } from './tile';
	import './arrival.css';

	interface Props {
		state: ArrivalState;
		box: HTMLElement | null;
		ondone: () => void;
	}
	let { state: run, box, ondone }: Props = $props();

	/** Room for a row below this is a phone, or a narrow panel. */
	const NARROW = 460;
	const GAP = 8;
	/** Until then the upload has the page to itself. */
	const HOLD_MS = 120;
	/** Shapes not known by now are guessed, so that the row never waits for a slow video. */
	const SHAPES_MS = 220;
	/** Nothing keeps the row on screen longer than this once the message is gone. */
	const LONGEST_MS = 1300;
	const FOLD_MS = 220;
	/** A drawn page has no picture to finish: it is full, and seen this long. */
	const PAGE_MS = 420;

	type Look = { shape: number; picture: Promise<Opened | null> };
	let root: HTMLElement | null = $state(null);
	let height = $state(136);
	let row = $state.raw<Row | null>(null);
	let looks: Look[] = [];
	/** Files that turned out to have no picture: they show the drawn page. */
	let pages = $state.raw<ReadonlySet<number>>(new Set());
	let shown = $state.raw<ReadonlySet<number>>(new Set());
	const canvases: (HTMLCanvasElement | null)[] = $state([]);
	const tiles = new Map<number, Tile>();
	let closed = false;
	let folding = false;
	let release: () => void = () => {};
	const handedOver = new Promise<void>((resolve) => { release = resolve; });
	// One upload, one look: a change of the setting meanwhile counts for the next one.
	const still = $calmArrival || !pixelsAreHonest();

	const count = $derived(run.files.length);
	const sent = $derived(run.files.map((_, index) => sentOf(run.overall, index, count)));
	const landing = $derived(run.stage === 'landing');
	const fill = (index: number) => (landing ? 1 : run.stage === 'stopping' ? 0 : aimOf(sent[index]));
	const restFill = $derived.by(() => {
		const from = row?.widths.length ?? 0;
		return count > from ? run.files.slice(from).reduce((sum, _, index) => sum + fill(from + index), 0) / (count - from) : 0;
	});

	const guess = (file: File) => (file.type.startsWith('image/') ? 4 / 3 : file.type.startsWith('video/') ? 16 / 9 : 0.8);

	onMount(() => {
		void begin();
		return () => {
			closed = true;
			for (const tile of tiles.values()) tile.close();
			tiles.clear();
			for (const look of looks) void look.picture.then((opened) => opened?.close());
			looks = [];
		};
	});

	async function begin(): Promise<void> {
		const room = root?.clientWidth ?? 0;
		height = room < NARROW ? 104 : 136;
		// A small upload is over in a moment: nothing competes with it until its message is out.
		await Promise.race([handedOver, new Promise((resolve) => setTimeout(resolve, HOLD_MS))]);
		await breath();
		if (closed) return;
		const most = Math.max(1, Math.floor((room + GAP) / (height * 0.72 + GAP)));
		looks = run.files.slice(0, most).map((file) => ({ shape: guess(file), picture: openPicture(file) }));
		const without = new Set<number>();
		await Promise.race([
			Promise.all(looks.map((look, index) => look.picture.then((opened) => { if (opened) look.shape = opened.shape; else { look.shape = 0.8; without.add(index); } }))),
			new Promise((resolve) => setTimeout(resolve, SHAPES_MS))
		]);
		if (closed) return;
		pages = without;
		const shapes = run.files.map((file, index) => looks[index]?.shape ?? guess(file));
		row = fitRow(shapes, room, height, GAP);
		await tick();
		// One after the other, in the order they go up: the first is needed first.
		for (let index = 0; index < row.widths.length && !closed; index++) await fillTile(index, row.widths[index]);
	}

	async function fillTile(index: number, width: number): Promise<void> {
		const canvas = canvases[index];
		const opened = await looks[index]?.picture;
		if (closed) return;
		const noPicture = () => { tiles.get(index)?.close(); tiles.delete(index); pages = new Set(pages).add(index); if (landing) setTimeout(() => landed(index), PAGE_MS); };
		if (!opened || !canvas) return noPicture();
		const size = canvasSize(width, height, window.devicePixelRatio || 1);
		const pixels = await opened.copy(size.width, size.height);
		opened.close();
		if (closed) return;
		if (!pixels) return noPicture();
		await breath();
		const tile = new Tile(canvas, still);
		tiles.set(index, tile);
		tile.follow(sent[index]);
		if (landing) tile.arrive(delayOf(index), () => landed(index));
		if (!(await tile.show(pixels, run.kind))) { if (!closed) noPicture(); return; }
		if (run.stage === 'stopping') tile.drain();
		shown = new Set(shown).add(index);
	}

	$effect(() => {
		if (run.stage === 'sending') for (const [index, tile] of tiles) tile.follow(sent[index]);
		else if (run.stage === 'stopping') for (const tile of tiles.values()) tile.drain();
	});

	// ---- landing: every picture finishes, a breath apart, then the row folds
	const delayOf = (index: number) => Math.min(index * 45, 180);
	const finished = new Set<number>();
	function landed(index: number): void {
		finished.add(index);
		const waiting = row ? row.widths.some((_, at) => !pages.has(at) && !finished.has(at)) : true;
		if (!waiting) setTimeout(fold, 70);
	}
	$effect(() => {
		if (landing) return untrack(land);
	});
	function land(): (() => void) | undefined {
		release();
		if (still || document.hidden) { ondone(); return; }
		const latest = setTimeout(fold, LONGEST_MS - FOLD_MS);
		const hidden = () => { if (document.hidden) ondone(); };
		document.addEventListener('visibilitychange', hidden);
		for (const [index, tile] of tiles) tile.arrive(delayOf(index), () => landed(index));
		const pagesOnly = row?.widths.every((_, index) => pages.has(index)) ? setTimeout(fold, PAGE_MS) : undefined;
		return () => { clearTimeout(latest); clearTimeout(pagesOnly); document.removeEventListener('visibilitychange', hidden); };
	}
	function fold(): void {
		if (folding || closed) return;
		folding = true;
		if (!box?.animate) { ondone(); return; }
		const away = box.animate(
			[{ height: `${box.offsetHeight}px`, opacity: 1 }, { opacity: 0, offset: 0.6 }, { height: '0px', opacity: 0 }],
			{ duration: FOLD_MS, easing: 'cubic-bezier(0.2, 0, 0, 1)', fill: 'forwards' }
		);
		away.onfinish = () => { ondone(); void tick().then(() => away.cancel()); };
	}
</script>

<div class="upload-arrival" class:upload-arrival--moving={!still} aria-hidden="true" bind:this={root} style:height={`${height}px`} style:gap={`${GAP}px`}>
	{#if row}
		{#each row.widths as width, index (index)}
			<span class="upload-arrival__tile" style:width={`${width}px`}>
				{#if pages.has(index)}
					<span class="upload-arrival__fill" style:transform={`scaleY(${fill(index)})`}></span>
					<span class="upload-arrival__page">
						<Icon name="file" size={52} stroke={1.1} />
						<span class="upload-arrival__ext">{fileExtLabel(run.files[index].name)}</span>
					</span>
					<span class="upload-arrival__name">{run.files[index].name}</span>
				{:else}
					<canvas class="upload-arrival__picture" class:upload-arrival__picture--there={shown.has(index)} bind:this={canvases[index]}></canvas>
				{/if}
			</span>
		{/each}
		{#if row.more > 0}
			<span class="upload-arrival__tile upload-arrival__tile--more" style:width={`${row.moreWidth}px`}>
				<span class="upload-arrival__fill" style:transform={`scaleY(${restFill})`}></span>
				<span class="upload-arrival__more">+{row.more}</span>
			</span>
		{/if}
	{/if}
</div>
