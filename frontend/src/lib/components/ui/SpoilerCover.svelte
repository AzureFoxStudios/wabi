<!--
	A picture or clip that stays covered until somebody opens it. Whatever is around it takes the click.
	While it is covered there is no picture under here: its file is not asked for, neither the small copy
	nor the first moment of a film, so nothing of it can shine through or lie on the device.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { _ } from '$lib/i18n';
	import Icon from './Icon.svelte';

	interface Props {
		on: boolean;
		/** Too small for the word: the crossed-out eye alone. */
		small?: boolean;
		/** Nothing around it gives it a size, as in a viewer: it takes one of its own. */
		own?: boolean;
		/** What is covered. Left out where only the cover stands. */
		children?: Snippet;
	}
	let { on, small = false, own = false, children }: Props = $props();
</script>

{#if on}
	<span class="cover" class:cover--own={own} class:cover--small={small}><Icon name="eyeOff" size={16} />{#if !small}{$_('gallery.spoiler')}{/if}</span>
{:else}
	{@render children?.()}
{/if}

<style>
	.cover { display: flex; align-items: center; justify-content: center; gap: 8px; box-sizing: border-box; width: 100%; height: 100%; overflow: hidden; background: var(--w-sink); color: var(--w-text); font: var(--w-t-label); }
	/* On a dark ground a small one has no edge of its own, and the eye would stand there alone. */
	.cover--small { border-radius: inherit; box-shadow: inset 0 0 0 var(--w-bw) var(--w-line); }
	/* A common photo shape, as large as the place allows. What is under it has its own once it is here. */
	.cover--own { width: min(100cqw, 133cqh, 720px); height: auto; aspect-ratio: 4 / 3; border: var(--w-bw) solid var(--w-line); border-radius: inherit; }
</style>
