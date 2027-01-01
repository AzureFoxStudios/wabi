<script lang="ts">
	import { _ } from '$lib/i18n';
	import { channels, currentChannel } from '$lib/socket';
	import { switchChannel } from '$lib/channelStore';
    import { currentUser } from '$lib/presenceIdentity';
	import SharedProjectBoard from './business/SharedProjectBoard.svelte';
	import ProjectCalendar from './business/ProjectCalendar.svelte';
	import ProjectBriefing from './business/ProjectBriefing.svelte';
	import ProjectDecisions from './business/ProjectDecisions.svelte';
	import ProjectReviews from './business/ProjectReviews.svelte';
	import ProjectWorkroom from './business/ProjectWorkroom.svelte';
	import BaseModal from './BaseModal.svelte';
	import ProjectSearch from './business/ProjectSearch.svelte';
	import ProjectRules from './business/ProjectRules.svelte';
	import WikiChannel from './WikiChannel.svelte';
	import ForumChannel from './ForumChannel.svelte';
	import GalleryChannel from './GalleryChannel.svelte';
	import LoreWorkspace from './LoreWorkspace.svelte';
    import ProjectConnections from './ProjectConnections.svelte';
	import { dropProjectDraft, projectDraftNews, projectDrafts, settleArrived, textOf, wordsOf } from '$lib/business/projectDrafts.svelte';
	import { projectChannelBar, toggleProjectChannelBar } from '$lib/projectChrome';
    import { fetchPluginInventory } from '$lib/addonInventory';
    import { getServerUrl } from '$lib/serverUrl';
    import { pendingNav } from '$lib/pendingNav';
    import { onMount, tick, untrack } from 'svelte';
	import { isMobile } from '$lib/layoutStoreStates';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';
	import type { MenuEntry } from './context-menu/ContextMenu.svelte';
	import Select from './ui/Select.svelte';
	import EmptyState from './ui/EmptyState.svelte';
	import Tooltip from './ui/Tooltip.svelte';
	import UnfinishedLine from './ui/UnfinishedLine.svelte';
	let { discussionActive = false, discussionAvailable = false, onDiscussionChange = () => {} }: {
		discussionActive?: boolean;
		discussionAvailable?: boolean;
		onDiscussionChange?: (active: boolean) => void;
	} = $props();

	type ProjectChannel = { id: string; name: string; type?: string | null; description?: string | null };
	type View = 'plan' | 'briefing' | 'decisions' | 'reviews' | 'workroom' | 'automations' | 'calendar' | 'wiki' | 'forum' | 'gallery' | 'files' | 'connections';
	let searchTrigger = $state<HTMLButtonElement>();
	async function closeSearch() {
		searchRoom = null;
		await tick();
		searchTrigger?.focus({ preventScroll: true });
	}
	let searchRoom = $state<string | null>(null);
	let searchFilters = $state({ query: '', kind: '', span: 'any', everywhere: false });
	$effect(() => {
		void selectedId;
		searchRoom = null;
		searchFilters = { query: '', kind: '', span: 'any', everywhere: false };
	});
	let remembered: string | null = $state(null);
	let tab: View = $state('plan');
    let connectionsEnabled=$state(false);
    onMount(()=>{
        let disposed=false;
        const refresh=async()=>{
            const origin=getServerUrl();const inventory=await fetchPluginInventory();
            if(disposed || origin!==getServerUrl())return;
            connectionsEnabled=!!inventory?.some(a=>a.id==='project-workers' && a.enabled===true);
            if(!connectionsEnabled && tab==='connections')tab='plan';
        };
        void refresh();const poll=setInterval(()=>{if(document.visibilityState==='visible')void refresh();},15000);
        return()=>{disposed=true;clearInterval(poll);};
    });
	let projects = $derived(($channels as ProjectChannel[]).filter(channel => channel.type === 'planning' || channel.type === 'lore'));
	let selected = $derived(projects.find(channel => channel.id === $currentChannel)
		?? projects.find(channel => channel.id === remembered) ?? projects[0]);
	// Which project it is, as plain text: the objects are new whenever the list of channels comes again.
	const selectedId = $derived(selected?.id ?? ''), selectedName = $derived(selected?.name ?? '');
	/** A link to something in this project opens the tab that shows it; the tab then opens the thing itself. */
	const linkedView: Record<string, View> = { lore_file: 'files', forum_post: 'forum', wiki_page: 'wiki', gallery: 'gallery', gallery_work: 'gallery', project_card: 'plan' };
	$effect(() => {
		const link = $pendingNav;
		const view = link && linkedView[link.kind];
		if (view && 'channelId' in link && link.channelId === selectedId) { searchRoom = null; tab = view; onDiscussionChange(false); }
	});
	function choose(id: string): void {
		if (id === selected?.id) return;
		remembered = id;
		switchChannel(id);
		if (projects.find(channel => channel.id === id)?.type !== 'lore' && tab === 'files') tab = 'plan';
	}
	/** A card that another page of this project asked the board to open. */
	let openTaskId: string | null = $state(null);
	function openCard(id: string): void { openTaskId = id; openView('plan'); }
	let openNew = $state(false);
	/** Words of this person that wait on the pages of this project, and the page each belongs to. */
	const placeViews: Record<string, View> = { card: 'plan', decision: 'decisions', review: 'reviews', verdict: 'reviews', rule: 'automations', fill: 'automations', offer: 'workroom', checkin: 'workroom' };
	const unfinished = $derived.by(() => {
		void $projectDraftNews; void $currentUser?.id;
		if (!selectedId) return [];
		const room = selectedId;
		return projectDrafts.places(room).map((place) => {
			const words = projectDrafts.peek(room, place)?.words;
			return { place, title: wordsOf(words), text: textOf(words), view: place.startsWith('decision:card:') ? 'briefing' as const : placeViews[place.split(':')[0]] ?? 'plan' };
		});
	});
	let allUnfinished = $state(false);
	let signal = $state(0);
	// What was sent and did arrive, though its answer got lost, goes out of that list.
	$effect(() => { void $projectDraftNews; void signal; if (selectedId) void settleArrived(selectedId); });
	/** The draft somebody pressed Go on at: the page it belongs to opens that one. */
	let goingOn = $state({ place: '', view: '' });
	const wanted = $derived(goingOn.view === tab ? goingOn.place : '');
	function goOn(place: string, view: View): void {
		goingOn = { place, view };
		if (place === 'card:new') openNew = true;
		else if (place.startsWith('card:')) openTaskId = place.slice('card:'.length);
		openView(view);
	}
	function openView(view: View): void {
		tab = view;
		onDiscussionChange(false);
	}

	/**
	 * A project channel is its own masthead (the same 56 + 40 as every other stage) until the
	 * person asks for the channel's bar back, or on a phone, where the one 52px bar stays.
	 */
	const ownMast = $derived(discussionAvailable && !$isMobile && !$projectChannelBar);
	/** On a phone the bar above names the room. Opened from any other room, the project needs its own name, and the way to the next one. */
	const nameOnTop = $derived($isMobile && !discussionAvailable && projects.length > 1);
	const glyph = $derived(selected?.type === 'lore' ? 'box' as const : 'columns' as const);
	const topic = $derived(selected?.description?.trim() ?? '');
	type Page = { id: View | 'discussion'; label: string };
	/** The page in front. Discussion is the room's own conversation, shown by the chat around this. */
	const here = $derived(discussionActive ? 'discussion' : tab);
	function go(id: Page['id']): void {
		if (id === 'discussion') onDiscussionChange(true);
		else openView(id);
	}
	const pages = $derived.by(() => {
		const list: Page[] = [
			{ id: 'plan', label: $_('project_detail.tab_board') },
			{ id: 'calendar', label: $_('project_calendar.heading') },
			{ id: 'briefing', label: $_('pflow.catch_up') }
		];
		if (selected?.type === 'lore') list.push({ id: 'files', label: $_('places.files') });
		if (discussionAvailable) list.push({ id: 'discussion', label: $_('pw.discussion') });
		return list;
	});
	const tools = $derived.by(() => {
		const list: Page[] = [
			{ id: 'decisions', label: $_('pflow.decisions') },
			{ id: 'reviews', label: $_('pflow.reviews') },
			{ id: 'workroom', label: $_('pflow.workroom') },
			{ id: 'automations', label: $_('pflow.automations') }
		];
		if (connectionsEnabled) list.push({ id: 'connections', label: $_('user.popout.connections') });
		return list;
	});
	const resources: Page[] = $derived([
		{ id: 'wiki', label: $_('places.wiki') },
		{ id: 'forum', label: $_('places.forum') },
		{ id: 'gallery', label: $_('places.gallery') }
	]);
	const about = $derived(topic ? `${selected?.name} · ${topic}` : selected?.name);

	/**
	 * Where the row has no room for a readable name and every page, the two menus become one, "More".
	 * If that is not enough, pages go into it too, the first of LEAVING first; Board always stays. A mouse
	 * cannot scroll the row. On a phone a finger can, so there the pages pass under "More" instead.
	 */
	const READABLE_NAME = 200, SHORT_NAME = 100;
	const LEAVING: Page['id'][] = ['calendar', 'briefing', 'files', 'discussion'];
	let mast = $state<HTMLElement>(), strip = $state<HTMLElement>();
	let mastWidth = $state(0);
	let folded = $state(false);
	let inMore = $state<Page['id'][]>([]);
	function tooTight(readable: number): boolean {
		const name = mast?.querySelector('.project-name__text');
		const cut = name ? Math.min(name.scrollWidth, readable) - name.clientWidth : 0;
		return cut > 1 || (!!strip && strip.scrollWidth - strip.clientWidth > 1);
	}
	let fitting = 0;
	/** `keep`: "More" stays if it is there. Taking it away for a moment closes it and takes the focus off it. */
	async function refit(keep = false): Promise<void> {
		const turn = ++fitting;
		const inStrip = () => document.activeElement?.closest('.project-tabs button');
		let focused = inStrip();
		// An earlier turn would measure what a later one has already changed.
		const measured = async () => { await tick(); return turn === fitting; };
		if (!keep) folded = false;
		inMore = [];
		if (!(await measured())) return;
		if (!folded && tooTight(READABLE_NAME)) {
			// A menu that has just closed gives the focus back to its button only now.
			focused ??= inStrip();
			folded = true;
			if (!(await measured())) return;
		}
		const scrolls = $isMobile && matchMedia('(pointer: coarse)').matches;
		if (folded && !scrolls) for (const id of LEAVING) {
			if (!tooTight(SHORT_NAME)) break;
			if (!pages.some(page => page.id === id)) continue;
			inMore = [...inMore, id];
			if (!(await measured())) return;
		}
		strip?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
		if (focused && !focused.isConnected) (strip?.querySelector<HTMLElement>('.view-group.active') ?? strip?.querySelector<HTMLElement>('.view-group'))?.focus({ preventScroll: true });
	}
	// What stands in the row. Plain values: every reconnect brings new objects for the same project, and measuring
	// again would close an open menu.
	const manyProjects = $derived(projects.length > 1), hasTopic = $derived(!!topic);
	$effect(() => { void [ownMast, selectedId, selectedName, manyProjects, hasTopic]; untrack(() => void refit()); });
	// A narrower row needs "More" at least as much as before.
	let lastWidth = 0;
	$effect(() => {
		const narrower = mastWidth < lastWidth;
		lastWidth = mastWidth;
		untrack(() => void refit(narrower));
	});
	// A menu wears the name of its open page, so another page can need more room or less.
	$effect(() => { void here; untrack(() => void refit(true)); });
	/** The same row with other letters: at once, or when the menu closes that measuring would take away. */
	let measureLater = false;
	function lettersChanged(): void {
		measureLater = !!strip?.querySelector('[aria-expanded="true"]');
		if (!measureLater) void refit();
	}
	function menuMoved(open: boolean): void {
		if (open || !measureLater) return;
		measureLater = false;
		void refit(true);
	}
	$effect(() => { void $_; untrack(lettersChanged); });
	onMount(() => {
		document.fonts?.addEventListener('loadingdone', lettersChanged);
		return () => document.fonts?.removeEventListener('loadingdone', lettersChanged);
	});
	// The text size changes the words and not the row: Board is always there, and its own width tells.
	$effect(() => {
		const board = strip?.querySelector('button');
		if (!board || typeof ResizeObserver === 'undefined') return;
		let width = board.offsetWidth;
		const observer = new ResizeObserver(() => {
			if (board.offsetWidth === width) return;
			width = board.offsetWidth;
			lettersChanged();
		});
		observer.observe(board);
		return () => observer.disconnect();
	});
	/** Rooms are made by the owner and admins, as in the sidebar. */
	const mayCreate = $derived(['owner', 'admin'].includes($currentUser?.highestRole ?? ''));
</script>

{#snippet group(label: string, sections: { label: string; pages: Page[] }[])}
	{@const active = sections.flatMap(section => section.pages).find(page => page.id === here)}
	<Menu {label} heading={label} triggerLabel={active ? `${label}: ${active.label}` : undefined} onopenchange={menuMoved} class={active ? 'view-group active' : 'view-group'}
		aria-current={active ? 'page' : undefined}
		items={sections.flatMap((section): MenuEntry[] => [
			...(section.label && sections.length > 1 ? [{ id: section.label, type: 'kicker' as const, label: section.label }] : []),
			...section.pages.map(page => ({ ...page, keepCase: true, hint: unfinished.some((one) => one.view === page.id) ? $_('drafts.tag') : null, role: 'menuitemradio' as const, checked: page.id === here, onSelect: () => go(page.id) }))
		])}>
		{active ? active.label : label}<Icon name="chevDown" size={14} />
	</Menu>
{/snippet}

<!-- In the row above the views its name goes beside it, or it would lie over the last one. -->
{#snippet settingsButton(placement: 'left' | 'bottom')}
	<Tooltip text={$_('pw.settings')} {placement}>
		<button type="button" class="w-ibtn" aria-label={$_('pw.settings')} onclick={() => window.dispatchEvent(new CustomEvent('wabi:channel-settings', { detail: { channelId: selected.id } }))}><Icon name="gear" /></button>
	</Tooltip>
{/snippet}

{#snippet barToggle()}
	{#if discussionAvailable && !$isMobile}
		<Tooltip text={$_('pw.channel_bar')} placement="bottom">
			<button type="button" class="w-ibtn project-bar-toggle" aria-pressed={$projectChannelBar} aria-label={$_('pw.channel_bar')} onclick={toggleProjectChannelBar}><Icon name={$projectChannelBar ? 'chevUp' : 'chevDown'} /></button>
		</Tooltip>
	{/if}
{/snippet}

<svelte:window ononline={() => signal++} />
<section class="project-workspace" class:discussion-active={discussionActive} aria-label={$_('pw.aria')}>
	{#if selected}
		<div class="project-mast" class:project-mast--full={ownMast} class:project-mast--named={nameOnTop} bind:this={mast} bind:clientWidth={mastWidth}>
			{#if ownMast || nameOnTop}
				<div class="project-name-row">
					<h2 class="project-name" title={about} aria-label={about}>
						<Icon name={glyph} class="project-name__glyph" />
						<!-- A finger cannot hover: the menu under the name also says what the open project is about. -->
						{#if projects.length > 1 || topic}
							<Menu
								class="project-name__switch"
								label={projects.length > 1 ? $_('pw.choose') : selected.name}
								heading={projects.length > 1 ? $_('pw.choose') : null}
								items={projects.map((project) => ({ id: project.id, label: project.name, keepCase: true, icon: project.type === 'lore' ? 'box' as const : 'columns' as const, hint: project.id === selected.id ? topic : null, role: 'menuitemradio' as const, checked: project.id === selected.id, onSelect: () => choose(project.id) }))}
							><span class="project-name__text">{selected.name}</span><Icon name={projects.length > 1 ? 'chevUpDown' : 'chevDown'} size={14} /></Menu>
						{:else}<span class="project-name__text">{selected.name}</span>{/if}
					</h2>
				</div>
			{/if}
			<div class="project-nav-row">
				<nav class="project-tabs" class:folded aria-label={$_('pw.views')} bind:this={strip}>
					{#each pages as page (page.id)}
						{#if !inMore.includes(page.id)}<button type="button" class:active={page.id === here} aria-current={page.id === here ? 'page' : undefined} onclick={() => go(page.id)}>{page.label}</button>{/if}
					{/each}
					<span class="project-tabs__rule" aria-hidden="true"></span>
					{#if folded}
						{@render group($_('common.more'), [{ label: '', pages: pages.filter(page => inMore.includes(page.id)) }, { label: $_('pflow.tools'), pages: tools }, { label: $_('pflow.resources'), pages: resources }])}
					{:else}
						{@render group($_('pflow.tools'), [{ label: $_('pflow.tools'), pages: tools }])}
						{@render group($_('pflow.resources'), [{ label: $_('pflow.resources'), pages: resources }])}
					{/if}
				</nav>
				<Tooltip text={$_('pflow.search_project')} placement="bottom">
					<button bind:this={searchTrigger} class="w-btn w-btn--quiet search-project" type="button" aria-haspopup="dialog" aria-label={$_('pflow.search_project')} onclick={() => searchRoom = selected.id}>
						<Icon name="search" size={16} /><span>{$_('pflow.search')}</span>
					</button>
				</Tooltip>
				{#if ownMast}
					<div class="project-tools">{@render settingsButton('bottom')}{@render barToggle()}</div>
				{:else}
					<div class="project-tools">
						{#if projects.length > 1 && !$isMobile}<Select class="project-switch" ariaLabel={$_('pw.choose')} heading={$_('pw.choose')} align="end" value={selected.id} options={projects.map((project) => ({ value: project.id, label: project.name }))} onchange={choose} />{/if}
						{@render settingsButton('bottom')}
						{@render barToggle()}
					</div>
				{/if}
			</div>
		</div>
		{#if searchRoom === selected.id}
			<BaseModal isOpen size="lg" title={$_('pflow.search_project')} closeLabel={$_('common.close')} initialFocus="input[type=search]" onClose={closeSearch}>
				<ProjectSearch channelId={selected.id} bind:filters={searchFilters} onNavigate={() => searchRoom = null} onOpenCard={openCard} onOpenDecisions={() => openView('decisions')} onOpenReviews={() => openView('reviews')} />
			</BaseModal>
		{/if}
		{#if discussionActive}<p class="discussion-intro">{$_('pw.discussion_desc')}</p>{/if}
		{#if !discussionActive}<div class="project-content">
			{#key selected.id}
				{#if tab === 'plan'}
					<!-- Repository history belongs to Files, not a second strip above the Board. -->
					{#if unfinished.length}<div class="unfinished-lines">
						{#each unfinished.slice(0, allUnfinished ? undefined : 3) as { place, title, text, view } (place)}<UnfinishedLine {title} {text} onopen={() => goOn(place, view)} ondiscard={() => dropProjectDraft(selected.id, place)} />{/each}
						{#if unfinished.length > 3 && !allUnfinished}<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => (allUnfinished = true)}>{$_('drafts.more', { values: { n: unfinished.length - 3 } })}</button>{/if}
					</div>{/if}
					<SharedProjectBoard channelId={selected.id} {openTaskId} {openNew} onOpened={() => { openTaskId = null; openNew = false; }} />
				{:else if tab === 'briefing'}<ProjectBriefing channelId={selected.id} onOpenCard={openCard} onOpenDecisions={() => openView('decisions')} onOpenReviews={() => openView('reviews')} />
				{:else if tab === 'decisions'}<ProjectDecisions channelId={selected.id} {wanted} onOpenCard={openCard} />
				{:else if tab === 'reviews'}<ProjectReviews channelId={selected.id} {wanted} onOpenCard={openCard} />
				{:else if tab === 'workroom'}<ProjectWorkroom channelId={selected.id} onOpenCard={openCard} />
				{:else if tab === 'automations'}<ProjectRules channelId={selected.id} {wanted} onOpenCard={openCard} />
				{:else if tab === 'calendar'}<ProjectCalendar channelId={selected.id} />
				{:else if tab === 'connections' && connectionsEnabled}<ProjectConnections channelId={selected.id} />
				{:else if tab === 'wiki'}<WikiChannel channelId={selected.id} draftSurface="project" />
				{:else if tab === 'forum'}<ForumChannel channelId={selected.id} draftSurface="project" />
				{:else if tab === 'gallery'}<GalleryChannel channelId={selected.id} />
				{:else if selected.type === 'lore'}<LoreWorkspace />
				{:else}<SharedProjectBoard channelId={selected.id} />{/if}
			{/key}
		</div>{/if}
	{:else}
		<div class="project-page">
			<EmptyState
				variant="top"
				icon="columns"
				title={$_('pw.no_project')}
				text={mayCreate ? $_('pw.no_project_desc') : $_('pw.no_project_member')}
				action={mayCreate ? $_('pw.create') : undefined}
				onaction={() => window.dispatchEvent(new CustomEvent('wabi:create-channel', { detail: { type: 'planning' } }))}
			/>
		</div>
	{/if}
</section>

<style>
	.project-workspace {
		flex: 1;
		display: flex;
		flex-direction: column;
		width: 100%;
		height: 100%;
		min-width: 0;
		min-height: 0;
		background: var(--w-bg);
		color: var(--w-text);
	}
	.project-workspace.discussion-active { flex: none; height: auto; }

	/* Keep project actions pinned while the view strip scrolls. */
	.project-mast {
		flex: none;
		display: grid;
		grid-template-rows: 40px;
		box-sizing: border-box;
		min-width: 0;
		padding: 0 var(--w-gutter);
		border-bottom: var(--w-bw) solid var(--w-line);
		background: var(--w-bg);
	}
	/* A long name gives way to the pages, down to a few letters; only then do the pages scroll. */
	.project-mast--full { display: flex; column-gap: 24px; }
	.project-mast--full > * { height: var(--w-head-a); }
	.project-mast--full .project-nav-row { flex: 1 1 auto; }

	.project-name-row { flex: 0 1000 auto; display: flex; align-items: center; min-width: 8rem; max-width: 40%; }
	.project-name { display: flex; align-items: center; gap: 8px; min-width: 0; margin: 0; font: var(--w-t-title); letter-spacing: 0.005em; }
	.project-name :global(.project-name__glyph) { flex: none; color: var(--w-sig); }
	.project-name__text { min-width: 0; margin-block: -4px; padding-block: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.project-name :global(.project-name__switch) {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
		height: 36px;
		margin: 0 0 0 -8px;
		padding: 0 8px;
		border: 0;
		border-radius: var(--radius-md);
		background: none;
		color: inherit;
		font: inherit;
		letter-spacing: inherit;
		cursor: pointer;
		transition: background-color var(--w-dur-1) var(--w-ease);
	}
	.project-name :global(.project-name__switch > svg) { flex: none; color: var(--w-faint); }
	.project-name :global(.project-name__switch:is(:hover, [aria-expanded='true'])) { background: var(--w-raise); }
	.project-name :global(.project-name__switch:focus-visible) { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.project-tools { flex: none; display: flex; align-items: center; gap: 4px; margin-inline-start: auto; }

	.project-nav-row { display: flex; align-items: stretch; gap: 12px; min-width: 0; }
	/* Words only, on the rule; the row scrolls when a phone cannot hold every view. */
	.project-tabs { flex: 1 1 auto; display: flex; align-items: stretch; gap: 14px; min-width: 0; margin-inline: -6px; overflow-x: auto; overflow-y: hidden; scrollbar-width: none; mask-image: linear-gradient(to right, var(--w-text) calc(100% - 16px), transparent); }
	.project-tabs :global(.view-group) { height: auto; align-self: stretch; display: inline-flex; align-items: center; gap: 4px; }
	.project-tabs { padding-inline-end: 18px; }
	/* "More" holds its place at the end while the pages pass under it. */
	.project-tabs.folded { margin-inline-end: 0; padding-inline-end: 0; scroll-padding-inline-end: 96px; mask-image: none; }
	.project-tabs.folded :global(.view-group) { position: sticky; inset-inline-end: 0; z-index: 1; background: var(--w-bg); }
	.project-tabs.folded .project-tabs__rule { display: none; }
	.search-project { align-self: center; flex: none; }
	.project-mast--full .search-project span { display: none; }
	@container stage (max-width: 920px) {
		.project-mast--full { column-gap: 12px; }
		.project-mast--full .project-name { font-size: calc(20px * var(--w-fs)); }
		.project-tabs { gap: 4px; }
		.project-nav-row { gap: 4px; }
		.search-project span { display: none; }
	}
	.project-tabs::-webkit-scrollbar { display: none; }
	.project-tabs :global(button) {
		position: relative;
		flex: none;
		padding: 0 6px;
		border: 0;
		background: none;
		color: var(--w-mute);
		font: var(--w-t-label);
		white-space: nowrap;
		cursor: pointer;
		transition: color var(--w-dur-1) var(--w-ease);
	}
	.project-tabs :global(button:is(:hover, .active)) { color: var(--w-text); }
	.project-tabs :global(button.active)::after { content: ''; position: absolute; inset-inline: 6px; bottom: 0; height: 2px; border-radius: 2px 2px 0 0; background: var(--w-sig); }
	.project-tabs :global(button):focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; border-radius: var(--radius-inner); }
	.project-tabs__rule { flex: none; align-self: center; width: var(--w-bw); height: 16px; background: var(--w-line); }
	.project-tools :global(.project-switch) { max-width: 14rem; }

	.discussion-intro { flex: none; margin: 0; padding: 8px var(--w-gutter); border-bottom: var(--w-bw) solid var(--w-line); color: var(--w-mute); font: var(--w-t-small); }

	.project-content { flex: 1; display: flex; flex-direction: column; width: 100%; min-width: 0; min-height: 0; }
	.project-content > :global(*) { flex: 1 1 auto; min-height: 0; }
	.project-content > .unfinished-lines { flex: none; padding-inline: var(--w-gutter); }
	.project-content :global(.wiki-channel), .project-content :global(.forum-channel), .project-content :global(.gallery-channel) { width: 100%; min-width: 0; }
	.project-page { flex: 1 1 auto; box-sizing: border-box; min-height: 0; overflow-y: auto; padding: 24px var(--w-gutter) 40px; }

	@media (max-width: 768px) {
		.project-mast { grid-template-rows: 44px; }
		.project-mast--named { grid-template-rows: 44px 44px; }
		.project-mast--named .project-name-row { max-width: none; }
		.project-mast--named .project-name { font-size: calc(20px * var(--w-fs)); }
		.project-mast--named :global(.project-name__switch) { height: 44px; }
		.project-tabs.folded :global(.view-group) { margin-inline-start: 12px; }
		.project-tabs.folded :global(.view-group)::before { content: ''; position: absolute; inset-block: 0; right: 100%; width: 22px; background: linear-gradient(to right, transparent, var(--w-bg)); pointer-events: none; }
	}
</style>
