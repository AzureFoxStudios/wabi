<script lang="ts">
	import { currentWatchNotice } from '$lib/watchPresence';
	import { watchWord } from '$lib/watchCopy';
	import { currentChannel } from '$lib/socket';

	const notice = $derived($currentWatchNotice);

	async function join(): Promise<void> {
		if (!$currentChannel) return;
		const watch = await import('$lib/watchTogether');
		const view = await import('$lib/watchView');
		const nav = await import('$lib/workspaceNavigationState');
		watch.joinWatch($currentChannel);
		view.watchViewOpen.set(true);
		nav.selectWorkspaceView('watch');
	}
</script>

{#if notice?.running}
	<div class="watch-notice" data-watch-notice>
		<span>
			{watchWord('notice', { name: notice.startedBy || watchWord('someone'), title: notice.title || watchWord('a_video'), n: notice.viewerCount })}
		</span>
		<button type="button" class="w-btn w-btn--sm" onclick={() => void join()}>{watchWord('join')}</button>
	</div>
{/if}

<style>
	.watch-notice {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		padding: 0.4rem 0.9rem;
		border-bottom: var(--w-bw, 1px) solid var(--w-line);
		color: var(--w-mute);
		font: var(--w-t-small);
	}
</style>
