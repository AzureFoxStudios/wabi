<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { FlowPlayer } from '$lib/whiteboard/flowPlayer';
	import { elements } from '$lib/whiteboard/boardStore';
	import { showFlow } from '$lib/whiteboard/flowFit';
	import { isFlowNode } from '$lib/whiteboard/flowMap';
	import Icon from './ui/Icon.svelte';

	interface Props {
		player: FlowPlayer;
		readOnly?: boolean;
		/** The others on the board do not get to see it. */
		alone?: boolean;
		/** There is a link something can travel along. */
		ready?: boolean;
	}
	let { player, readOnly = false, alone = false, ready = true }: Props = $props();
	const round = $derived($player.shown?.round ?? 0);
	const running = $derived($player.shown !== null);
</script>

<div class="flow-bar" role="group" aria-label={$_('wb.tool_flow')}>
	{#if !readOnly}
		<button type="button" class="w-ibtn" disabled={!ready && !$player.playing} onclick={() => ($player.playing ? player.pause() : player.play())} title={$_($player.playing ? 'wb.flow_pause' : 'wb.flow_play')} aria-label={$_($player.playing ? 'wb.flow_pause' : 'wb.flow_play')}><Icon name={$player.playing ? 'pause' : 'play'} size={18} /></button>
		<button type="button" class="w-btn w-btn--quiet" disabled={!ready} onclick={player.once}>{$_('wb.flow_once')}</button>
		<button type="button" class="w-ibtn" disabled={!running} onclick={player.reset} title={$_('wb.flow_reset')} aria-label={$_('wb.flow_reset')}><Icon name="refresh" size={18} /></button>
	{/if}
	<button type="button" class="w-ibtn" onclick={(event) => showFlow(event.currentTarget, $elements.filter(isFlowNode))} title={$_('wb.flow_show')} aria-label={$_('wb.flow_show')}><Icon name="map" size={18} /></button>
	<span class="flow-bar__round">{$_('wb.flow_round', { values: { n: round } })}</span>
	{#if $player.by && $player.playing}<span class="flow-bar__who">{$_('wb.flow_by', { values: { name: $player.by } })}</span>{/if}
	{#if alone && !readOnly && running}<span class="flow-bar__who">{$_('wb.flow_alone')}</span>{/if}
</div>

<style>
	.flow-bar {
		position: absolute;
		inset-block-end: 12px;
		inset-inline-start: 50%;
		z-index: 21;
		display: flex;
		align-items: center;
		gap: 4px;
		box-sizing: border-box;
		width: max-content;
		max-width: calc(100% - 24px);
		padding: 4px 6px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg);
		transform: translateX(-50%);
		white-space: nowrap;
	}
	:global([dir='rtl']) .flow-bar {
		transform: translateX(50%);
	}
	.flow-bar__round {
		min-width: 64px;
		padding-inline: 6px;
		font: var(--w-t-small);
		font-variant-numeric: tabular-nums;
	}
	.flow-bar__who {
		overflow: hidden;
		padding-inline-end: 6px;
		color: var(--w-mute);
		font: var(--w-t-small);
		text-overflow: ellipsis;
	}
	/* The tools lie along the bottom there. */
	@container wb (max-width: 560px) {
		.flow-bar {
			inset-block: 8px auto;
		}
	}
</style>
