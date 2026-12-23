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
	.strip { flex: none; padding: 6px calc(var(--w-gutter) - 6px); border-bottom: var(--w-bw) solid var(--w-line); }
	ol { margin: 0; padding: 0; list-style: none; }
	li { position: relative; }
	li:not(:last-child)::before { content: ''; position: absolute; left: 9px; top: 17px; bottom: -9px; width: 1px; background: var(--w-line-strong); }
	button { display: grid; grid-template-columns: 7px minmax(0, 1fr) auto auto; align-items: center; gap: 12px; width: 100%; height: 26px; padding: 0 6px; border: 0; border-radius: var(--radius-sm); background: none; color: var(--w-text); font: var(--w-t-small); text-align: start; cursor: pointer; }
	button:hover { background: var(--w-raise); }
	button:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.dot { position: relative; z-index: 1; box-sizing: border-box; width: 7px; height: 7px; border: 1px solid var(--w-mute); border-radius: var(--w-avr); background: var(--w-bg); }
	.message { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	small, .meta { color: var(--w-faint); font: var(--w-t-micro); font-variant-numeric: tabular-nums; }
</style>
