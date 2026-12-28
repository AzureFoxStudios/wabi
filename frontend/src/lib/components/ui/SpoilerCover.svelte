<!-- A picture or clip that stays covered until somebody opens it. Whatever is around it takes the click. -->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { _ } from '$lib/i18n';
	import Icon from './Icon.svelte';

	interface Props {
		on: boolean;
		/** Too small for the word: the crossed-out eye alone. */
		small?: boolean;
		/** The picture sets the size, instead of the box around it. */
		hug?: boolean;
		children: Snippet;
	}
	let { on, small = false, hug = false, children }: Props = $props();
</script>

<span class="cover" class:cover--on={on} class:cover--hug={hug}>
	{@render children()}
	{#if on}<span class="cover__says" class:cover__says--small={small}><Icon name="eyeOff" size={16} />{#if !small}{$_('gallery.spoiler')}{/if}</span>{/if}
</span>

<style>
	.cover { display: contents; }
	.cover--on { position: relative; display: block; width: 100%; height: 100%; overflow: hidden; container-type: inline-size; background: var(--w-sink); }
	/* A container takes no size from what is in it; the nearest one outside sets the blur instead. */
	.cover--on.cover--hug { width: auto; height: auto; container-type: normal; }
	/* What has no picture, or none that loads, still gets a cover to press. */
	.cover--on.cover--hug { min-width: 240px; min-height: 160px; }
	/* Blurred past the edge, so nothing sharp is left along it. */
	.cover--on > :global(:not(.cover__says)) { filter: blur(max(20px, 9cqi)) saturate(0.6); scale: 1.2; pointer-events: none; }
	.cover__says { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: 8px; background: color-mix(in srgb, var(--w-bg) 55%, transparent); color: var(--w-text); font: var(--w-t-label); }
	.cover__says--small { gap: 0; }
</style>
