<!-- One quiet line above the messages while others watch something here. Whoever watches doesn't get it. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { getUserByIdentityId, userLookup } from '$lib/userLookupStore';
	import { watchingChannel, watchNotices } from '$lib/watchPresence';

	let { channelId }: { channelId: string } = $props();

	const notice = $derived(channelId === $watchingChannel ? null : $watchNotices[channelId]);
	const name = $derived(getUserByIdentityId(notice?.userId ?? undefined, $userLookup)?.username || notice?.name || $_('watch.someone'));
	const count = $derived(notice?.viewerCount ?? 0);
	const people = $derived(count === 1 ? $_('watch.one_person') : $_('watch.n_people', { values: { n: count } }));

	async function join(): Promise<void> {
		const watch = await import('$lib/watchTogether');
		void watch.openWatch(channelId);
	}
</script>

{#if notice}
	<div class="watch-notice" data-watch-notice>
		<span class="watch-notice__text">{$_('watch.notice', { values: { name, title: notice.title || $_('watch.a_video_small'), people } })}</span>
		<button type="button" class="w-btn w-btn--sm" onclick={() => void join()}>{$_('watch.join')}</button>
	</div>
{/if}

<style>
	.watch-notice {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 6px 16px;
		border-bottom: var(--w-bw) solid var(--w-line);
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.watch-notice__text {
		display: -webkit-box;
		min-width: 0;
		overflow: hidden;
		overflow-wrap: anywhere;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		line-clamp: 2;
	}
	.watch-notice > .w-btn {
		flex: none;
	}
</style>
