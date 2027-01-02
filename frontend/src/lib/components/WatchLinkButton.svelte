<!-- At a YouTube link in the chat: watch it with everybody here. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { channels } from '$lib/channelStore';
	import { watchKind, watchNotices, watchTogetherKnown } from '$lib/watchPresence';
	import { youtubeIdFrom } from '$lib/watchId';
	import Icon from './ui/Icon.svelte';

	let { url, channelId }: { url: string; channelId: string } = $props();

	const videoId = $derived(youtubeIdFrom(url));
	const offered = $derived($watchTogetherKnown === true && videoId !== null && watchKind($channels.find((one) => one.id === channelId)?.type));
	const runs = $derived(Boolean($watchNotices[channelId]?.running));

	async function go(): Promise<void> {
		const watch = await import('$lib/watchTogether');
		if (videoId) void watch.openWatch(channelId, videoId);
	}
</script>

{#if offered}
	<button type="button" class="w-btn w-btn--sm w-btn--quiet watch-link" onclick={() => void go()}><Icon name="watch" />{runs ? $_('watch.add_to_queue') : $_('watch.watch_together')}</button>
{/if}
