<script lang="ts">
	/* A shader in a message, with a press to play it, and the same one filling the window. */
	import ShaderView from '../shaders/ShaderView.svelte';
	import MediaViewer from './MediaViewer.svelte';
	import type { KnobValues } from '$lib/shaders/shaderFile';

	let { src, name, pictures = [] }: { src: string; name: string; pictures?: { src: string; name: string }[] } = $props();
	let big = $state(false);
	let values = $state<KnobValues>({});
</script>

<ShaderView {src} {name} {pictures} bind:values onbig={() => (big = true)} />
{#if big}
	<MediaViewer {name} onclose={() => (big = false)}><ShaderView {src} {name} {pictures} bind:values big now /></MediaViewer>
{/if}
