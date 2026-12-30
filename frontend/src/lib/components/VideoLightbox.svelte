<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { staysOnDevice } from '$lib/imageUtilities';
	import { isTauriRuntime } from '$lib/tauri-platform';
	import { _ } from '$lib/i18n';
	import MediaViewer from './message/MediaViewer.svelte';
	import Icon from './ui/Icon.svelte';

	interface Props {
		videoUrl?: string | null;
		nameOf?: (url: string) => string | null | undefined;
		onClose?: () => void;
	}
	let { videoUrl = null, nameOf, onClose = () => {} }: Props = $props();

	const name = $derived.by(() => {
		if (!videoUrl) return '';
		const shared = nameOf?.(videoUrl);
		if (shared) return shared;
		try {
			return decodeURIComponent(new URL(videoUrl, window.location.origin).pathname.split('/').pop() || 'video');
		} catch {
			return 'video';
		}
	});
</script>

{#if videoUrl}
	<MediaViewer {name} onclose={onClose}>
		{#snippet actions()}
			<!-- The app has no tab for something that exists only on this device. -->
			{#if !(staysOnDevice(videoUrl) && isTauriRuntime())}<a class="w-ibtn" href={shownUrl(videoUrl)} target="_blank" rel="noopener noreferrer" aria-label={$_('messages.viewer.open_new_tab')} title={$_('messages.viewer.open_new_tab')}><Icon name="externalLink" /></a>{/if}
		{/snippet}
		<!-- svelte-ignore a11y_media_has_caption (people's own uploads carry no captions) -->
		<video controls autoplay src={shownUrl(videoUrl)}>{$_('messages.viewer.video_not_supported')}</video>
	</MediaViewer>
{/if}

<style>
	video {
		display: block;
		max-width: 100%;
		max-height: 100%;
		min-height: 0;
	}
</style>
