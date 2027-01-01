<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { boardStore, elements, layers, viewport } from '$lib/whiteboard/boardStore';
	import { notForBoard } from '$lib/whiteboard/boardKeys';
	import { LEAST_ZOOM } from '$lib/whiteboard/coords';
	import { boxesOnBoard, nextZoom, someInView, viewOfAll, zoomedTo } from '$lib/whiteboard/boardFit';
	import { freeRoom } from '$lib/whiteboard/flowFit';
	import { paintedArea } from '$lib/whiteboard/rasterLayers';
	import Icon from './ui/Icon.svelte';

	let bar = $state<HTMLDivElement>()!;
	let size = $state({ width: 0, height: 0 });
	const percent = $derived(Math.round($viewport.zoom * 100));
	const boxes = $derived(boxesOnBoard($elements, $layers, paintedArea));
	/** There is a drawing, and none of it is on screen. */
	const lost = $derived(size.width > 0 && boxes.length > 0 && !someInView(boxes, $viewport, size.width, size.height));

	const step = (closer: boolean) => boardStore.setViewport(zoomedTo($viewport, nextZoom($viewport.zoom, closer), freeRoom(bar)));
	const whole = () => boardStore.setViewport(zoomedTo($viewport, 1, freeRoom(bar)));
	const all = () => boardStore.setViewport(viewOfAll(boxes, freeRoom(bar)));

	/** Shift+1 and Shift+0, wherever these keys give another sign. */
	function key(event: KeyboardEvent): void {
		if (!event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || notForBoard(event)) return;
		const run = { Digit1: all, Digit0: whole }[event.code];
		if (!run) return;
		event.preventDefault();
		run();
	}

	onMount(() => {
		const stage = bar.closest('.whiteboard-stage') ?? bar;
		const seen = new ResizeObserver(() => (size = { width: stage.clientWidth, height: stage.clientHeight }));
		seen.observe(stage);
		return () => seen.disconnect();
	});
</script>

<svelte:window onkeydown={key} />
<div class="zoom-bar" bind:this={bar} role="group" aria-label={$_('wb.zoom')}>
	<button type="button" class="w-ibtn zoom-bar__step" disabled={$viewport.zoom <= LEAST_ZOOM} onclick={() => step(false)} title={$_('wb.zoom_out')} aria-label={$_('wb.zoom_out')}><Icon name="minus" size={16} /></button>
	<button type="button" class="w-btn w-btn--quiet zoom-bar__percent" onclick={whole} title={$_('wb.zoom_whole')} aria-label="{$_('wb.zoom_whole')}: {percent} %">{percent} %</button>
	<button type="button" class="w-ibtn zoom-bar__step" disabled={percent >= 1000} onclick={() => step(true)} title={$_('wb.zoom_in')} aria-label={$_('wb.zoom_in')}><Icon name="plus" size={16} /></button>
	<button type="button" class={lost ? 'w-btn' : 'w-ibtn'} disabled={!boxes.length} onclick={all} title={$_('wb.show_all')} aria-label={$_('wb.show_all')} data-wb-action="show-all"><Icon name="fit" size={16} />{#if lost}<span>{$_('wb.show_all')}</span>{/if}</button>
</div>

<style>
	.zoom-bar {
		position: absolute;
		inset-block-end: 12px;
		inset-inline-end: 12px;
		z-index: 20;
		display: flex;
		align-items: center;
		padding: 2px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg);
		user-select: none;
	}
	.zoom-bar__percent {
		min-width: 60px;
		justify-content: center;
		padding-inline: 4px;
		font-variant-numeric: tabular-nums;
	}
	/* The bar of a flow map stands in the middle there. */
	@container wb (max-width: 900px) {
		:global(.has-flow) .zoom-bar {
			inset-block-end: 68px;
		}
	}
	/* A slim board: the tools lie along the bottom, so it stands over them, and two buttons have to do. */
	@container wb (max-width: 560px) {
		.zoom-bar,
		:global(.has-flow) .zoom-bar {
			inset-block-end: 68px;
			inset-inline-end: 8px;
			padding: 0;
		}
		.zoom-bar :global(button) {
			min-width: 44px;
			min-height: 44px;
		}
		/* The options lie where it stands. */
		.zoom-bar .zoom-bar__step,
		:global(.whiteboard-stage:has(.wb-options)) .zoom-bar {
			display: none;
		}
	}
</style>
