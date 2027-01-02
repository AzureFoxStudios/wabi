<!--
	Search in this project, or in every room the person is in. Each hit says what it is, where it stands
	and when, and opens there. It looks for letters, not for meaning, and says when old chat was not read.
-->
<script lang="ts">
	import { thing, type Thing } from '$lib/context-menu/thing';
	import { refLink } from '$lib/context-menu/thingLinks';
	import { downloadStored } from '$lib/context-menu/thingActs';
	import { onMount, untrack } from 'svelte';
	import { _, dateLocale } from '$lib/i18n';
	import { openChannel } from '$lib/channelNavigation';
	import { channels } from '$lib/channelStore';
	import { isCovered } from '$lib/spoilers';
	import { mediaUrl } from '$lib/mediaUrl';
	import { openMessage } from '$lib/messageLinks';
	import { navigateToRef } from '$lib/navigateToRef';
	import { openUploadAndTell } from '$lib/openUpload';
	import { fetchMembers, WorkflowError } from '$lib/business/projectWorkflow';
	import { findIn, HIT_KINDS, longEnough, marked, SEARCH_SPANS, searchPath, type Found, type Hit, type SearchSpan } from '$lib/business/projectSearch';
	import { isPicture } from '$lib/business/projectReviews';
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import { attachmentCover, hasOwnCover } from '$lib/components/message/messageItemUtils';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Select from '$lib/components/ui/Select.svelte';

	let { filters = $bindable(), onNavigate, channelId, onOpenCard, onOpenDecisions, onOpenReviews }: {
		filters: { query: string; kind: string; span: string; everywhere: boolean };
		onNavigate: () => void;
		channelId: string; onOpenCard: (taskId: string) => void; onOpenDecisions: () => void; onOpenReviews: () => void;
	} = $props();
	let query = $state(untrack(() => filters.query));
	let kind = $state(untrack(() => filters.kind));
	let span = $state(untrack(() => filters.span));
	let everywhere = $state(untrack(() => filters.everywhere));
	let loading = $state(false);
	let error = $state('');
	let found = $state<Found | null>(null);
	/** What the results belong to: the field may say something else by now. */
	let searched = $state('');
	let names = $state<Record<number, string>>({});
	let epoch = 0;
	let field: HTMLInputElement;

	const ICONS: Record<Hit['kind'], IconName> = { card: 'columns', decision: 'checkCircle', review: 'eye', page: 'book', post: 'forum', message: 'chat', file: 'file' };
	const day = (micros: number) => new Date(micros / 1000).toLocaleDateString($dateLocale, { year: 'numeric', month: 'short', day: 'numeric' });
	/** By the server, or because this person hides everything on it: then the words wait here too. */
	const roomOf = (hit: Hit) => $channels.find((room) => String(room.id) === hit.roomId);
	/** A picture or film in a message has a cover of its own, as in the chat. Any other file waits with its message. */
	const coverOf = (hit: Hit) => hit.workId ?? (hit.kind === 'file' && hasOwnCover({ fileName: hit.title }, false) ? attachmentCover(hit.id, { fileUrl: hit.link }) : hit.id);
	const isHidden = (hit: Hit) => Boolean(hit.covered) || hit.state === 'spoiler'
		|| ((hit.kind === 'message' || hit.kind === 'file') && $isCovered(coverOf(hit), false, roomOf(hit)?.forceSpoiler === true));
	/** A server from before this finds a picture of an album and does not say whether it is covered. Then it is not loaded here. */
	const tellsCovers = (hit: Hit) => Boolean(hit.workId || hit.state);
	function standing(hit: Hit): string {
		if (isHidden(hit)) return $_('pflow.se_spoiler');
		if (!hit.state || hit.state === 'message') return '';
		if (hit.kind === 'decision') return $_(`pflow.state_${hit.state}`);
		if (hit.kind === 'review') return $_(hit.state === 'withdrawn' ? 'pflow.rv_closed' : `pflow.rv_state_${hit.state}`);
		return $_(`project_map.${hit.state === 'todo' ? 'to_do' : hit.state}`);
	}
	const facts = (hit: Hit) => [$_(`pflow.se_kind_${hit.kind}`), standing(hit), everywhere ? hit.roomName : '', hit.authorUserId == null ? '' : names[hit.authorUserId] ?? '', day(hit.atMicros)].filter(Boolean).join(' · ');

	async function search(): Promise<void> {
		const mine = ++epoch;
		if (!longEnough(query)) { found = null; error = ''; loading = false; return; }
		const words = query;
		loading = true;
		error = '';
		try {
			const next = await findIn(channelId, searchPath(words, kind, span as SearchSpan, everywhere, Date.now()));
			if (mine !== epoch) return;
			found = next;
			searched = words;
		} catch (cause) {
			if (mine !== epoch) return;
			found = null;
			const refused = cause instanceof WorkflowError && [401, 403].includes(cause.status);
			error = refused ? $_('project_schedule.access_removed') : $_('pflow.se_failed');
		} finally { if (mine === epoch) loading = false; }
	}
	onMount(() => {
		field.focus();
		if (longEnough(query)) void search();
		void fetchMembers(channelId).then((members) => { names = Object.fromEntries(members.map((member) => [member.id, member.name])); }).catch(() => {});
		return () => { epoch++; };
	});
	$effect(() => { filters = { query, kind, span, everywhere }; });
	function open(hit: Hit): void {
		onNavigate();
		const here = hit.roomId === channelId;
		// Under its cover it opens where it hangs, and is pressed there.
		if (hit.workId && isHidden(hit)) {
			// A project has a gallery of its own among its tabs; albums of other rooms hang beside the chat.
			if (['gallery', 'planning', 'lore'].includes(roomOf(hit)?.type ?? '')) void navigateToRef({ kind: 'gallery_work', channelId: hit.roomId, workId: hit.workId });
			else openChannel(hit.roomId);
		}
		else if (hit.kind === 'message' || (hit.kind === 'file' && hit.state)) openMessage(hit.roomId, hit.id);
		else if (hit.kind === 'file') { if (hit.link) void openUploadAndTell(mediaUrl(hit.link), { name: hit.title }); }
		else if (hit.kind === 'page') void navigateToRef({ kind: 'wiki_page', channelId: hit.roomId, pageId: hit.id });
		else if (hit.kind === 'post') void navigateToRef({ kind: 'forum_post', channelId: hit.roomId, postId: hit.id });
		else if (!here) openChannel(hit.roomId);
		else if (hit.kind === 'card') onOpenCard(hit.id);
		else if (hit.kind === 'decision') onOpenDecisions();
		else onOpenReviews();
	}

	/** What a hit is decides its menu; a message, a decision and a review only open. */
	const HIT_THING = { file: 'file', page: 'wiki_page', post: 'thread', card: 'card' } as const;
	function hitThing(hit: Hit): Thing | null {
		const kind = HIT_THING[hit.kind as keyof typeof HIT_THING];
		if (!kind) return null;
		// Under its cover the menu knows no more than the row does: no name, and nothing that leads to the file.
		if (isHidden(hit)) return { kind, title: $_('gallery.spoiler'), actions: () => ({ open: () => open(hit) }) };
		const link = hit.kind === 'file' ? hit.link : undefined;
		const about = { id: hit.id, slug: hit.id, title: hit.title, channelId: hit.roomId };
		const page = hit.kind === 'page' ? { kind: 'wiki_page' as const, ...about } : hit.kind === 'post' ? { kind: 'forum_post' as const, ...about } : null;
		return {
			kind,
			title: hit.title,
			actions: () => ({
				open: () => open(hit),
				href: page ? refLink(page) : null,
				copyText: page || link ? null : hit.title,
				// A file sent in an encrypted room is opened in its message, where its key is.
				download: link && !hit.state ? () => downloadStored(hit.title, link) : undefined
			})
		};
	}
</script>

{#snippet words(text: string)}{#each marked(text, searched) as part}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}{/snippet}

<section class="search" aria-label={$_('pflow.search')}>
	<LoadLine active={loading} label={$_('pflow.se_looking')} class="search-load" />
	<form role="search" onsubmit={(event) => { event.preventDefault(); void search(); }}>
		<div class="w-field words"><Icon name="search" size={16} /><input type="search" bind:this={field} bind:value={query} maxlength="200" aria-label={$_('pflow.se_words')} placeholder={$_('pflow.se_words')} /></div>
		<button type="submit" class="w-btn w-btn--primary" disabled={!longEnough(query)}>{$_('pflow.search')}</button>
		<Select label={$_('pflow.se_what')} heading={$_('pflow.se_what')} options={[{ value: '', label: $_('pflow.se_all') }, ...HIT_KINDS.map((value) => ({ value, label: $_(`pflow.se_kind_${value}`) }))]} bind:value={kind} onchange={() => void search()} />
		<Select label={$_('pflow.se_when')} heading={$_('pflow.se_when')} options={SEARCH_SPANS.map((value) => ({ value, label: $_(`pflow.se_span_${value}`) }))} bind:value={span} onchange={() => void search()} />
		<label class="all"><input type="checkbox" bind:checked={everywhere} onchange={() => void search()} />{$_('pflow.se_everywhere')}</label>
	</form>
	{#if error}<Notice title={error} onretry={() => void search()} retryLabel={$_('common.retry')} />
	{:else if found}
		<p class="meta" role="status">{found.total > found.items.length ? $_('pflow.se_first', { values: { n: found.items.length, total: found.total } }) : $_('pflow.se_found', { values: { n: found.total } })}{#if found.olderMessagesNotRead}{' '}{$_('pflow.se_older')}{/if}</p>
		{#if !found.total}<p class="meta">{$_('pflow.se_nothing')}</p>{/if}
		<ul>
			{#each found.items as hit (`${hit.kind}/${hit.roomId}/${hit.workId ?? hit.id}/${hit.title}`)}
				{@const hidden = isHidden(hit)}
				<li use:thing={hitThing(hit)}>
					<button type="button" data-thing-link onclick={() => open(hit)}>
						{#if !hidden && hit.link && tellsCovers(hit) && isPicture({ label: hit.title, role: 'reference', link: hit.link, lore: null })}<img src={mediaUrl(hit.link)} alt="" loading="lazy" />{:else}<Icon name={ICONS[hit.kind]} size={16} />{/if}
						<span class="body">
							{#if hit.title && !hidden}<span class="title">{@render words(hit.title)}</span>{/if}
							{#if hit.snippet && !hidden}<span class="snippet">{@render words(hit.snippet)}</span>{/if}
							<span class="meta">{facts(hit)}</span>
						</span>
					</button>
				</li>
			{/each}
		</ul>
	{:else}<p class="meta">{$_('pflow.se_hint')}</p>{/if}
</section>

<style>
	.search { position: relative; box-sizing: border-box; min-width: 0; overflow-y: auto; padding: 14px var(--w-gutter) 40px; color: var(--w-text); }
	.search > :global(.search-load) { position: absolute; inset: 0 0 auto; }
	form { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; max-width: 52rem; padding-bottom: 12px; }
	.words { flex: 1 1 16rem; gap: 8px; min-width: 0; color: var(--w-faint); }
	.words input { flex: 1; min-width: 0; }
	.all { display: flex; align-items: center; gap: 8px; min-height: 32px; font: var(--w-t-ui); cursor: pointer; }
	p { margin: 0 0 8px; }
	.meta { color: var(--w-mute); font: var(--w-t-small); }
	ul { max-width: 52rem; margin: 0; padding: 0; list-style: none; }
	li button { display: grid; grid-template-columns: 40px minmax(0, 1fr); gap: 12px; align-items: start; width: 100%; padding: 10px 0; border: 0; border-bottom: var(--w-bw) solid var(--w-line); background: none; color: var(--w-text); text-align: start; cursor: pointer; }
	li button > :global(svg) { justify-self: center; margin-top: 2px; color: var(--w-mute); }
	li button:hover .title { text-decoration: underline; text-decoration-color: var(--w-line-strong); text-underline-offset: 3px; }
	li button:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; border-radius: var(--radius-sm); }
	img { width: 40px; height: 40px; border-radius: var(--radius-sm); background: var(--w-sink); object-fit: cover; }
	.body { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
	.title { font: var(--w-t-ui); font-weight: 500; }
	.snippet { font: var(--w-t-small); }
	mark { background: var(--w-accent-soft); color: inherit; border-radius: 2px; }
</style>
