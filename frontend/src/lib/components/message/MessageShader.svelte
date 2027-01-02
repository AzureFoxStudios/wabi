<script lang="ts">
	/* A shader in a message, with a press to play it, and the same one filling the window. */
	import ShaderView from '../shaders/ShaderView.svelte';
	import MediaViewer from './MediaViewer.svelte';
	import type { Beside, KnobValues } from '$lib/shaders/shaderFile';
	import { modelsInRoom } from '$lib/shaders/roomModels';

	let { src, name, room = '', pictures = [], models = [] }: { src: string; name: string; room?: string; pictures?: Beside[]; models?: Beside[] } = $props();
	let big = $state(false);
	let values = $state<KnobValues>({});
	let on = $state('');
	const roomModels = (used: string) => $modelsInRoom(room, models, used);
</script>

<ShaderView {src} {name} {pictures} {models} {roomModels} bind:values bind:on onbig={() => (big = true)} />
{#if big}
	<MediaViewer {name} onclose={() => (big = false)}><ShaderView {src} {name} {pictures} {models} {roomModels} bind:values bind:on big now /></MediaViewer>
{/if}
