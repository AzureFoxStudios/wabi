<script lang="ts">
	/*
		A 3D file in a message. The viewer downloads when a message has one; until it is here the
		space it will take is held, so the conversation does not jump.
	*/
	import { _ } from '$lib/i18n';
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';

	let { src, fileName, height = 320 }: { src: string; fileName: string; height?: number } = $props();
</script>

{#await import('../ModelViewerLauncher.svelte')}
	<div class="model-wait" style:height="{height}px" role="status" aria-label={fileName}></div>
{:then module}
	<module.default {src} {fileName} {height} />
{:catch}
	<p class="model-missing"><a href={shownUrl(src)} download={fileName}>{fileName}</a> <span>{$_('panel_host.failed_hint')}</span></p>
{/await}

<style>
	.model-wait {
		border-radius: var(--radius-md);
		background: var(--w-bg2);
	}
	.model-missing {
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.model-missing a {
		color: var(--w-accent);
	}
</style>
