<script lang="ts">
	import { _ } from '$lib/i18n';
	import { forumAuthors } from '$lib/forumIdentity';
	import { wikiDate, wikiRevisionCaption, wikiTimestamp } from '$lib/wikiHelpers';
	import type { WikiPage, WikiRevision } from '$lib/wikiStore';
	import Icon from './ui/Icon.svelte';
	import Skeleton from './ui/Skeleton.svelte';

	interface Props {
		page: WikiPage;
		revisions: WikiRevision[];
		status: 'idle' | 'loading' | 'ready' | 'failed';
		onSelectRevision: (revision: WikiRevision) => void;
		onClose: () => void;
		onCurrent: () => void;
		onRetry: () => void;
		activeRevisionId: string | null;
	}
	let { page, revisions, status, onSelectRevision, onClose, onCurrent, onRetry, activeRevisionId }: Props = $props();
	let newest = $derived([...revisions].reverse());
	let contributors = $derived([...new Set([page.authorUserId, ...newest.map(row => row.editorUserId)])]);
	function nameOf(id: number) {
		const user = $forumAuthors.get(id);
		return (user?.username || $_('wiki.revision_user', { values: { id } })) + (user?.isBot ? ' · ' + $_('wiki.bot') : '');
	}
</script>

<aside class="wiki-drawer-pane" aria-label={$_('wiki.history')}>
	<div class="wiki-drawer-header">
		<span class="wiki-drawer-header-label">{$_('wiki.history')}</span>
		<button type="button" class="w-ibtn wiki-drawer-close" aria-label={$_('wiki.close_revisions')} onclick={onClose}><Icon name="x" size={16} /></button>
	</div>
	<div class="wiki-history-creator">
		<p class="w-kicker">{$_('wiki.created_by')}</p>
		<p class="wiki-drawer-item-editor">{nameOf(page.authorUserId)}</p>
		<time class="wiki-drawer-item-time" datetime={wikiDate(page.createdAtMicros)?.toISOString()}>{wikiTimestamp(page.createdAtMicros)}</time>
		{#if status === 'ready' && contributors.length > 1}
			<p class="w-kicker">{$_('wiki.contributors')} · {contributors.length}</p>
			<ul class="wiki-history-names">
				{#each contributors as id (id)}
					<li><span class="wiki-av" aria-hidden="true">{nameOf(id).charAt(0).toUpperCase()}</span>{nameOf(id)}</li>
				{/each}
			</ul>
		{/if}
	</div>
	<div class="wiki-drawer-list">
		{#if status === 'failed'}
			<div class="wiki-empty">
				<p role="alert">{$_('wiki.history_failed')}</p>
				<button type="button" class="w-btn w-btn--quiet" onclick={onRetry}>{$_('common.retry')}</button>
			</div>
		{:else if status !== 'ready'}
			<Skeleton variant="row" rows={3} label={$_('wiki.history_loading')} />
		{:else if !newest.length}
			<div class="wiki-empty"><p>{$_('wiki.no_revisions')}</p></div>
		{:else}
			<button type="button" class="wiki-current-version" aria-current={!activeRevisionId ? 'true' : undefined} onclick={onCurrent}>
				<Icon name="history" size={16} />{$_('wiki.current_version')}
			</button>
			{#each newest as revision, index (revision.revisionId)}
				{@const caption = wikiRevisionCaption(revision, nameOf, wikiTimestamp, $_)}
				<button type="button" class="wiki-drawer-item" class:active={revision.revisionId === activeRevisionId}
					aria-current={revision.revisionId === activeRevisionId ? 'true' : undefined} onclick={() => onSelectRevision(revision)}>
					<span class="wiki-drawer-number">{newest.length - index}</span>
					<span>
						<span class="wiki-drawer-item-editor">{caption.who}</span>
						<time class="wiki-drawer-item-time" datetime={wikiDate(revision.createdAtMicros)?.toISOString()} aria-label={caption.when}>{wikiTimestamp(revision.createdAtMicros)}</time>
						{#if revision.summary}<span class="wiki-drawer-item-summary">{revision.summary}</span>{/if}
					</span>
				</button>
			{/each}
		{/if}
	</div>
</aside>
