<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	interface Props { before: string; after: string; beforeLabel?: string; afterLabel?: string; }
	let { before, after, beforeLabel = $_('lore_compare.before'), afterLabel = $_('lore_compare.after') }: Props = $props();
	let mode = $state<'split' | 'overlay'>('split');
	let reveal = $state(50);
	let zoom = $state(1);
</script>

<div class="compare" role="group" aria-label={$_('lore_compare.label')}>
	<div class="tools">
		<Segmented mode="pressed" label={$_('lore_compare.label')} options={[{ value: 'split', label: $_('lore_compare.split') }, { value: 'overlay', label: $_('lore_compare.overlay') }]} bind:value={mode} />
		<label>{$_('lore_compare.reveal')}<input class="w-range" style:--w-range-fill={`${reveal}%`} type="range" min="0" max="100" bind:value={reveal} /></label>
		<div class="zoom"><button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('messages.viewer.zoom_out')} onclick={() => zoom = Math.max(0.5, zoom - 0.25)}><Icon name="minus" size={16} /></button><output>{Math.round(zoom * 100)}%</output><button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('messages.viewer.zoom_in')} onclick={() => zoom = Math.min(3, zoom + 0.25)}><Icon name="plus" size={16} /></button></div>
	</div>
	<div class="stage" style={`--reveal: ${reveal}%; --zoom: ${zoom};`}>
		<div class="pane"><img src={before} alt={beforeLabel} /><span>{beforeLabel}</span></div>
		<div class="pane pane--after" class:pane--over={mode === 'overlay'}><img src={after} alt={afterLabel} /><span>{afterLabel}</span></div>
		{#if mode === 'split'}<i aria-hidden="true"></i>{/if}
	</div>
</div>

<style>
	.compare { display: flex; flex-direction: column; min-height: 320px; height: 100%; }
	.tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 20px; padding: 8px 12px; border-bottom: var(--w-bw) solid var(--w-line); }
	.tools label { display: flex; align-items: center; gap: 10px; color: var(--w-mute); font: var(--w-t-small); }
	.tools input { width: 160px; }
	.zoom { display: flex; align-items: center; gap: 4px; margin-inline-start: auto; }
	output { min-width: 40px; color: var(--w-mute); font: var(--w-t-mono); text-align: center; }
	.stage { position: relative; flex: 1; min-height: 260px; overflow: hidden; background: repeating-conic-gradient(var(--w-sink) 0 25%, var(--w-lift) 0 50%) 50% / 20px 20px; }
	.pane { position: absolute; inset: 0; display: grid; place-items: center; overflow: hidden; }
	.pane img { max-width: 100%; max-height: 100%; object-fit: contain; scale: var(--zoom); }
	.pane span { position: absolute; top: 8px; left: 8px; padding: 2px 8px; border-radius: var(--radius-sm); background: var(--w-bg); color: var(--w-text); font: var(--w-t-mono); }
	/* Split: the later picture covers the right of the line. Overlay: it fades in over the earlier one. */
	.pane--after { clip-path: inset(0 0 0 var(--reveal)); }
	.pane--after span { right: 8px; left: auto; }
	.pane--over { clip-path: none; opacity: calc(var(--reveal) / 100%); }
	i { position: absolute; inset-block: 0; left: var(--reveal); width: 2px; background: var(--w-accent); translate: -50%; }
</style>
