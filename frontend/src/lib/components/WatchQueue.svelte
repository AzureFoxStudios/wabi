<!-- What comes next: one row per video, its buttons at the end. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { getUserByIdentityId, userLookup } from '$lib/userLookupStore';
	import type { WatchItem } from '$lib/watchClock';
	import { moveWatch, removeWatch } from '$lib/watchTogether';
	import Icon from './ui/Icon.svelte';

	/** `mayMove`: the order belongs to everybody, unless one person controls it. `staff` takes out any. */
	let { queue, me, mayMove, staff }: { queue: WatchItem[]; me: string; mayMove: boolean; staff: boolean } = $props();
</script>

{#if queue.length}
	<ol class="watch-queue">
		{#each queue as item, index (item.id)}
			{@const title = item.title || $_('watch.a_video')}
			{@const who = getUserByIdentityId(item.addedBy, $userLookup)?.username || item.addedByName || $_('watch.someone')}
			<li class="watch-queue__row">
				<span class="watch-queue__text">
					<span class="watch-queue__title" title={item.title || undefined}>{title}</span>
					<span class="watch-queue__who">{$_('watch.added_by', { values: { name: who } })}</span>
				</span>
				<span class="watch-queue__acts">
					{#if mayMove && queue.length > 1}
						<button type="button" class="w-ibtn w-ibtn--sm" disabled={index === 0} aria-label={$_('watch.move_up', { values: { title } })} title={$_('watch.up')} onclick={() => moveWatch(item.id, index - 1)}><Icon name="chevUp" /></button>
						<button type="button" class="w-ibtn w-ibtn--sm" disabled={index === queue.length - 1} aria-label={$_('watch.move_down', { values: { title } })} title={$_('watch.down')} onclick={() => moveWatch(item.id, index + 1)}><Icon name="chevDown" /></button>
					{/if}
					{#if staff || item.addedBy === me}
						<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('watch.remove', { values: { title } })} title={$_('watch.take_out')} onclick={() => removeWatch(item.id)}><Icon name="x" /></button>
					{/if}
				</span>
			</li>
		{/each}
	</ol>
{:else}
	<p class="watch-queue__none">{$_('watch.nothing_next')}</p>
{/if}

<style>
	.watch-queue {
		display: flex;
		flex-direction: column;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.watch-queue__row {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 44px;
		padding: 4px 0;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.watch-queue__text {
		display: flex;
		flex: 1;
		flex-direction: column;
		min-width: 0;
	}
	.watch-queue__title {
		overflow: hidden;
		color: var(--w-text);
		font: var(--w-t-ui);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.watch-queue__who,
	.watch-queue__none {
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.watch-queue__who {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.watch-queue__acts {
		display: flex;
		flex: none;
	}
	/* A mouse or the keyboard brings them out; a finger has neither, so there they stay. */
	@media (hover: hover) and (pointer: fine) {
		.watch-queue__acts {
			opacity: 0;
			transition: opacity var(--w-dur-1) var(--w-ease);
		}
		.watch-queue__row:is(:hover, :focus-within) .watch-queue__acts {
			opacity: 1;
		}
	}
</style>
