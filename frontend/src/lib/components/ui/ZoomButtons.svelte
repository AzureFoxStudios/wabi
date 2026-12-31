<!--
	Smaller, how close, larger. The number in the middle goes back to the whole picture.

	  <ZoomButtons {zoom} />   zoom from createPictureZoom()
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { PictureZoom } from '$lib/zoom/pictureZoom';
	import Icon from './Icon.svelte';

	interface Props { zoom: Pick<PictureZoom, 'scale' | 'closer' | 'further' | 'whole'> }
	let { zoom }: Props = $props();
	const scale = $derived(zoom.scale);
</script>

<div class="zoom" role="group" aria-label={$_('messages.viewer.zoom')}>
	<button type="button" class="w-ibtn" aria-label={$_('messages.viewer.zoom_out')} title={$_('messages.viewer.zoom_out')} onclick={() => zoom.further()}><Icon name="minus" /></button>
	<button type="button" class="w-btn w-btn--quiet zoom__now" aria-label={$_('messages.viewer.zoom_whole', { values: { percent: Math.round($scale * 100) } })} title={$_('messages.viewer.reset_zoom')} onclick={() => zoom.whole()}>{Math.round($scale * 100)}%</button>
	<button type="button" class="w-ibtn" aria-label={$_('messages.viewer.zoom_in')} title={$_('messages.viewer.zoom_in')} onclick={() => zoom.closer()}><Icon name="plus" /></button>
</div>

<style>
	.zoom { display: flex; align-items: center; }
	.zoom__now { min-width: 60px; padding-inline: 4px; font: var(--w-t-mono); font-variant-numeric: tabular-nums; }
</style>
