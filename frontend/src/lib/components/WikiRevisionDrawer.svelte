<script lang="ts">
	import { _ } from '$lib/i18n';
	import { wikiRevisionCaption } from '$lib/wikiHelpers';
	import { findWikiAuthor, formatWikiTime, type WikiRevision } from '$lib/wikiStore';

	export let revisions: WikiRevision[] = [];
	export let onSelectRevision: ((revision: WikiRevision) => void) | undefined = undefined;
	export let onClose: (() => void) | undefined = undefined;
	export let activeRevisionId: string | null = null;
</script>

<div class="wiki-drawer-pane">
	<div class="wiki-drawer-header">
		<span class="wiki-drawer-header-label">{$_('wiki.revisions')}</span>
		{#if onClose}
			<button type="button" class="wiki-drawer-close" aria-label={$_('wiki.close_revisions')} on:click={onClose}>&#10005;</button>
		{/if}
	</div>
	<div class="wiki-drawer-list">
		{#if revisions.length === 0}
			<div class="wiki-empty" style="padding: var(--space-8);">
				<p>{$_('wiki.no_revisions')}</p>
			</div>
		{:else}
			{#each revisions as revision (revision.revisionId)}
				{@const caption = wikiRevisionCaption(revision, (id) => findWikiAuthor(id)?.username, formatWikiTime, $_)}
				<button
					type="button"
					class="wiki-drawer-item"
					class:active={revision.revisionId === activeRevisionId}
					on:click={() => onSelectRevision?.(revision)}
				>
					<div class="wiki-drawer-item-time">{caption.when}</div>
					<div class="wiki-drawer-item-editor">
						{caption.who}
					</div>
					{#if revision.summary}
						<div class="wiki-drawer-item-summary">{revision.summary}</div>
					{/if}
				</button>
			{/each}
		{/if}
	</div>
</div>
