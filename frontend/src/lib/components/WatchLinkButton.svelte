<script lang="ts">
	import { _ } from '$lib/i18n';
	import { currentWatchNotice, watchOfferedFor, watchTogetherKnown } from '$lib/watchPresence';
	import { youtubeIdFrom } from '$lib/watchId';
	import { channels } from '$lib/socket';

	let { url, channelId }: { url: string; channelId: string } = $props();
	const videoId = $derived(youtubeIdFrom(url));
	const channel = $derived($channels.find((entry) => entry.id === channelId));
	const offered = $derived($watchTogetherKnown && watchOfferedFor(channel?.type) && Boolean(videoId));
	const playing = $derived(Boolean($currentWatchNotice?.running));
	let busy = $state(false);

	async function go(): Promise<void> {
		if (!videoId || busy) return;
		busy = true;
		try {
			const watch = await import('$lib/watchTogether');
			const view = await import('$lib/watchView');
			const nav = await import('$lib/workspaceNavigationState');
			await watch.watchTogetherFromLink(channelId, url);
			view.watchViewOpen.set(true);
			nav.selectWorkspaceView('watch');
		} finally {
			busy = false;
		}
	}
</script>

{#if offered}
	<button type="button" class="w-btn w-btn--sm w-btn--quiet watch-link-btn" disabled={busy} onclick={() => void go()}>
		{playing ? $_('watch.add_to_queue') : $_('watch.watch_together')}
	</button>
{/if}
