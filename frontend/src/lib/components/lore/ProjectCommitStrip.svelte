<script lang="ts">
	/** The latest commits, shown above a project's board. */
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { currentUser, users, serverMembers } from '$lib/socket';
	import { resolveUserDisplayName } from '$lib/localNicknames';
	import { getLoreRepoHistory, parseLoreChannelId } from '$lib/api/lore';
	import { getApiBase } from '$lib/api/utils';
	import { getAuthToken } from '$lib/authSession';
	import { newestFirst, revisionSummary, revisionTime } from '$lib/lore/workspacePresentation';
	import { foldCommits, type TimelineEntry } from '$lib/lore/commitTimeline';

	let { channelId, onOpen }: { channelId: string; onOpen: () => void } = $props();
	let rows = $state<TimelineEntry[]>([]);

	onMount(() => {
		let gone = false;
		void (async () => {
			const id = parseLoreChannelId(channelId);
			const token = getAuthToken(getApiBase());
			if (!id || !token) return;
			// The strip is extra: a project with no repo or no read access just shows none.
			const history = await getLoreRepoHistory(token, id).catch(() => []);
			if (!gone) rows = foldCommits(newestFirst(history).map((row) => ({ ...row, timestamp: revisionTime(row.timestamp) ?? 0 })));
		})();
		return () => { gone = true; };
	});
	function author(row: TimelineEntry) {
		const user = row.authorId ? [$currentUser, ...$users, ...$serverMembers].find((member) => member?.dbUserId === row.authorId) : undefined;
		return user ? resolveUserDisplayName(user, row.authorName ?? '') : (row.authorName ?? '');
	}
	function when(value: number) {
		const millis = revisionTime(value);
		return millis === null ? '' : new Date(millis).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
	}
</script>

{#if rows.length}
	<section class="strip" aria-label={$_('lore_project.side_all_commits')}>
		<ol>
			{#each rows as row (row.hash)}
				<li>
					<button type="button" onclick={onOpen}>
						<span class="dot" aria-hidden="true"></span>
						<span class="message">{revisionSummary(row.message).title}{#if row.count > 1} <small>×{row.count}</small>{/if}</span>
						<span class="meta">{author(row)}</span>
						<span class="meta">{when(row.timestamp)}</span>
					</button>
				</li>
			{/each}
		</ol>
	</section>
{/if}

<style>
	.strip { flex: none; padding: 4px 16px; border-bottom: 1px solid var(--w-line); }
	ol { list-style: none; margin: 0; padding: 0; }
	li { position: relative; }
	li:not(:last-child)::before { content: ''; position: absolute; left: 9px; top: 16px; bottom: -8px; width: 1px; background: var(--w-line-strong); }
	button { display: grid; grid-template-columns: 7px minmax(0, 1fr) auto auto; align-items: center; gap: 12px; width: 100%; height: 24px; padding: 0 6px; border: 0; background: none; color: var(--w-text); font: inherit; font-size: .8rem; text-align: left; cursor: pointer; }
	button:hover { background: var(--w-raise); }
	.dot { width: 7px; height: 7px; border-radius: 50%; border: 1px solid var(--w-text); background: var(--w-bg2); position: relative; z-index: 1; box-sizing: border-box; }
	.message { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	small, .meta { color: var(--w-mute); font-size: .74rem; }
</style>
