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
	import { projectChannelBar, toggleProjectChannelBar } from '$lib/projectChrome';
    import { fetchPluginInventory } from '$lib/addonInventory';
    import { getServerUrl } from '$lib/serverUrl';
    import { pendingNav } from '$lib/pendingNav';
    import { onMount, tick } from 'svelte';
	import { isMobile } from '$lib/layoutStoreStates';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';
	import type { MenuEntry } from './context-menu/ContextMenu.svelte';
	import Select from './ui/Select.svelte';
	import EmptyState from './ui/EmptyState.svelte';
	import Tooltip from './ui/Tooltip.svelte';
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
		void selected?.id;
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
	/** A link to something in this project opens the tab that shows it; the tab then opens the thing itself. */
	const linkedView: Record<string, View> = { lore_file: 'files', forum_post: 'forum', wiki_page: 'wiki', gallery_work: 'gallery', project_card: 'plan' };
	$effect(() => {
		const link = $pendingNav;
		const view = link && linkedView[link.kind];
		if (view && 'channelId' in link && selected && link.channelId === selected.id) { searchRoom = null; tab = view; onDiscussionChange(false); }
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
	type Page = { id: View; label: string };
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

	/** Where the row has no room for a readable name and every page, the two menus become one, "More". */
	const READABLE_NAME = 200;
	let mast = $state<HTMLElement>(), strip = $state<HTMLElement>();
	let mastWidth = $state(0);
	let folded = $state(false);
	function tooTight(): boolean {
		const name = mast?.querySelector('.project-name__text');
		const cut = name ? Math.min(name.scrollWidth, READABLE_NAME) - name.clientWidth : 0;
		return cut > 1 || (!!strip && strip.scrollWidth - strip.clientWidth > 1);
	}
	let fitting = 0;
	async function refit(): Promise<void> {
		const turn = ++fitting;
		folded = false;
		await tick();
		if (turn === fitting) folded = tooTight(); // an earlier turn would measure what a later one has already folded
	}
	$effect(() => { void [mastWidth, ownMast, selected?.id, selected?.name, $_('pflow.tools')]; void refit(); });
	// A menu wears the name of its open page. Folding is enough here: unfolding would take the focus off "More".
	$effect(() => {
		void [tab, discussionActive];
		const turn = fitting;
		void tick().then(async () => {
			if (turn === fitting && !folded) folded = tooTight();
			await tick();
			strip?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
		});
	});
	onMount(() => {
		const measure = () => { if (!mast?.querySelector('[aria-expanded="true"]')) void refit(); };
		document.fonts?.addEventListener('loadingdone', measure);
		return () => document.fonts?.removeEventListener('loadingdone', measure);
	});
	/** Rooms are made by the owner and admins, as in the sidebar. */
	const mayCreate = $derived(['owner', 'admin'].includes($currentUser?.highestRole ?? ''));
</script>

{#snippet group(label: string, sections: { label: string; pages: Page[] }[])}
	{@const active = !discussionActive && sections.flatMap(section => section.pages).find(page => page.id === tab)}
	<Menu {label} heading={label} class={active ? 'view-group active' : 'view-group'}
		aria-current={active ? 'page' : undefined}
		items={sections.flatMap((section): MenuEntry[] => [
			...(sections.length > 1 ? [{ id: section.label, type: 'kicker' as const, label: section.label }] : []),
			...section.pages.map(page => ({ ...page, keepCase: true, role: 'menuitemradio' as const, checked: !discussionActive && page.id === tab, onSelect: () => openView(page.id) }))
		])}>
		{active ? active.label : label}<Icon name="chevDown" size={14} />
	</Menu>
{/snippet}

{#snippet viewTab(id: View, label: string)}
	{@const on = !discussionActive && tab === id}
	<button type="button" class:active={on} aria-current={on ? 'page' : undefined} onclick={() => openView(id)}>{label}</button>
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
					{@render viewTab('plan', $_('project_detail.tab_board'))}
					{@render viewTab('calendar', $_('project_calendar.heading'))}
					{@render viewTab('briefing', $_('pflow.catch_up'))}
					{#if selected.type === 'lore'}{@render viewTab('files', $_('places.files'))}{/if}
					{#if discussionAvailable}<button type="button" class:active={discussionActive} aria-current={discussionActive ? 'page' : undefined} onclick={() => onDiscussionChange(true)}>{$_('pw.discussion')}</button>{/if}
					<span class="project-tabs__rule" aria-hidden="true"></span>
					{#if folded}
						{@render group($_('common.more'), [{ label: $_('pflow.tools'), pages: tools }, { label: $_('pflow.resources'), pages: resources }])}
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
					<SharedProjectBoard channelId={selected.id} {openTaskId} onOpened={() => (openTaskId = null)} />
				{:else if tab === 'briefing'}<ProjectBriefing channelId={selected.id} onOpenCard={openCard} onOpenDecisions={() => openView('decisions')} onOpenReviews={() => openView('reviews')} />
				{:else if tab === 'decisions'}<ProjectDecisions channelId={selected.id} onOpenCard={openCard} />
				{:else if tab === 'reviews'}<ProjectReviews channelId={selected.id} onOpenCard={openCard} />
				{:else if tab === 'workroom'}<ProjectWorkroom channelId={selected.id} onOpenCard={openCard} />
				{:else if tab === 'automations'}<ProjectRules channelId={selected.id} onOpenCard={openCard} />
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
		.project-mast--full .project-name { font-size: 20px; }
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
	.project-content :global(.wiki-channel), .project-content :global(.forum-channel), .project-content :global(.gallery-channel) { width: 100%; min-width: 0; }
	.project-page { flex: 1 1 auto; box-sizing: border-box; min-height: 0; overflow-y: auto; padding: 24px var(--w-gutter) 40px; }

	@media (max-width: 768px) {
		.project-mast { grid-template-rows: 44px; }
		.project-mast--named { grid-template-rows: 44px 44px; }
		.project-mast--named .project-name-row { max-width: none; }
		.project-mast--named .project-name { font-size: 20px; }
		.project-mast--named :global(.project-name__switch) { height: 44px; }
		.project-tabs.folded :global(.view-group) { margin-inline-start: 12px; }
		.project-tabs.folded :global(.view-group)::before { content: ''; position: absolute; inset-block: 0; right: 100%; width: 22px; background: linear-gradient(to right, transparent, var(--w-bg)); pointer-events: none; }
	}
</style>
