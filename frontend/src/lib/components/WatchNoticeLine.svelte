<script lang="ts">
	import { _ } from '$lib/i18n';
	import { currentWatchNotice } from '$lib/watchPresence';
	import { currentChannel } from '$lib/socket';
	import { userLookup, getUserByIdentityId } from '$lib/userLookupStore';
	import { watchViewOpen } from '$lib/watchView';

	const notice = $derived($currentWatchNotice);
	const watching = $derived($watchViewOpen);
	const name = $derived(getUserByIdentityId(notice?.startedById ?? undefined, $userLookup)?.username || notice?.startedBy || $_('watch.someone'));
	const people = $derived((notice?.viewerCount ?? 0) === 1 ? $_('watch.one_person') : $_('watch.n_people', { values: { n: notice?.viewerCount ?? 0 } }));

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

{#if notice?.running && !watching}
	<div class="watch-notice" data-watch-notice>
		<span>
			{$_('watch.notice', { values: { name, title: notice.title || $_('watch.a_video'), people } })}
		</span>
		<button type="button" class="w-btn w-btn--sm" onclick={() => void join()}>{$_('watch.join')}</button>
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
