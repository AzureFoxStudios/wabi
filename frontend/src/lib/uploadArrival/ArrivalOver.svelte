<!--
	The same arrival laid over a thumbnail that is already on the page (the forum's composer): the
	parent is a positioned box with the picture in it. Until the copy is ready the thumbnail shows.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import type { ArrivalState } from './run';
	import { calmArrival } from './calm';
	import { sentOf } from './pace';
	import { openPicture, pixelsAreHonest } from './source';
	import { breath, canvasSize, Tile } from './tile';
	import './arrival.css';

	interface Props { state: ArrivalState; index: number }
	let { state: run, index }: Props = $props();

	let canvas: HTMLCanvasElement | null = $state(null);
	let there = $state(false);
	let tile = $state.raw<Tile | null>(null);
	const sent = $derived(sentOf(run.overall, index, run.files.length));

	onMount(() => {
		let closed = false;
		void (async () => {
			const file = run.files[index];
			if (!canvas || !file || !pixelsAreHonest()) return;
			await breath();
			if (closed) return;
			const opened = await openPicture(file);
			// A small upload can be over, and the place gone, before its picture is open.
			const size = canvas && canvasSize(canvas.clientWidth, canvas.clientHeight, window.devicePixelRatio || 1);
			const pixels = size && !closed ? await opened?.copy(size.width, size.height).catch(() => null) : null;
			opened?.close();
			if (closed || !pixels || !canvas) return;
			tile = new Tile(canvas, $calmArrival);
			tile.follow(sent);
			there = await tile.show(pixels, run.kind);
		})();
		return () => { closed = true; tile?.close(); };
	});
	$effect(() => { tile?.follow(sent); });
</script>

<canvas class="upload-arrival__over" class:upload-arrival__over--there={there} aria-hidden="true" bind:this={canvas}></canvas>
