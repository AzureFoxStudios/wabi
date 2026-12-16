<script lang="ts">
	import { _ } from '$lib/i18n';
	import { channels, currentChannel } from '$lib/socket';
	import { switchChannel } from '$lib/channelStore';
	import ProjectAIConnection from './ProjectAIConnection.svelte';
    import { currentUser } from '$lib/presenceIdentity';
    import ProjectAssistant from './ProjectAssistant.svelte';
	import SharedProjectBoard from './business/SharedProjectBoard.svelte';
	import ProjectSchedule from './business/ProjectSchedule.svelte';
	import WikiChannel from './WikiChannel.svelte';
	import LoreWorkspace from './LoreWorkspace.svelte';
    import ProjectConnections from './ProjectConnections.svelte';
	import ProjectCommitStrip from './lore/ProjectCommitStrip.svelte';
	import { projectChannelBar, toggleProjectChannelBar } from '$lib/projectChrome';
    import { fetchPluginInventory } from '$lib/addonInventory';
    import { getServerUrl } from '$lib/serverUrl';
    import { pendingNav } from '$lib/pendingNav';
    import { onMount } from 'svelte';
	let { discussionActive = false, discussionAvailable = false, onDiscussionChange = () => {} }: {
		discussionActive?: boolean;
		discussionAvailable?: boolean;
		onDiscussionChange?: (active: boolean) => void;
	} = $props();

	type ProjectChannel = { id: string; name: string; type?: string | null };
	let remembered: string | null = $state(null);
	let tab: 'plan' | 'schedule' | 'wiki' | 'files' | 'assistant' | 'connect-ai' | 'connections' = $state('plan');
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
	$effect(() => { if ($pendingNav?.kind === 'lore_file' && selected?.id === $pendingNav.channelId) { tab = 'files'; onDiscussionChange(false); } });
	function choose(event: Event): void {
		const id = (event.currentTarget as HTMLSelectElement).value;
		remembered = id;
		switchChannel(id);
		if (projects.find(channel => channel.id === id)?.type !== 'lore' && tab === 'files') tab = 'plan';
	}
	function openView(view: 'plan' | 'schedule' | 'wiki' | 'files' | 'assistant' | 'connect-ai' | 'connections'): void {
		tab = view;
		onDiscussionChange(false);
	}
</script>

<section class="project-workspace" class:discussion-active={discussionActive} aria-label={$_('pw.aria')}>
	{#if selected}
		<div class="project-nav-row">
			<nav class="project-tabs" aria-label={$_('pw.views')}>
				<button type="button" class:active={!discussionActive && tab === 'plan'} aria-current={!discussionActive && tab === 'plan' ? 'page' : undefined} onclick={() => openView('plan')}><span aria-hidden="true">▦</span> {$_('project_detail.tab_board')}</button>
				<button type="button" class:active={!discussionActive && tab === 'schedule'} aria-current={!discussionActive && tab === 'schedule' ? 'page' : undefined} onclick={() => openView('schedule')}><span aria-hidden="true">≡</span> {$_('project_schedule.heading')}</button>
				<button type="button" class:active={!discussionActive && tab === 'wiki'} aria-current={!discussionActive && tab === 'wiki' ? 'page' : undefined} onclick={() => openView('wiki')}><span aria-hidden="true">▤</span> {$_('places.wiki')}</button>
				<button type="button" class:active={!discussionActive && tab === 'assistant'} aria-current={!discussionActive && tab === 'assistant' ? 'page' : undefined} onclick={() => openView('assistant')}><span aria-hidden="true">✧</span> {$_('pw.assistant')}</button>
                {#if $currentUser?.highestRole === 'owner'}
                    <button type="button" class:active={!discussionActive && tab === 'connect-ai'} aria-current={!discussionActive && tab === 'connect-ai' ? 'page' : undefined} onclick={() => openView('connect-ai')}>{$_('pai.toggle')}</button>
                {/if}
                {#if connectionsEnabled}<button type="button" class:active={!discussionActive && tab==='connections'} aria-current={!discussionActive && tab==='connections'?'page':undefined} onclick={()=>openView('connections')}><span aria-hidden="true">◈</span> {$_('user.popout.connections')}</button>{/if}
				{#if selected.type === 'lore'}<button type="button" class:active={!discussionActive && tab === 'files'} aria-current={!discussionActive && tab === 'files' ? 'page' : undefined} onclick={() => openView('files')}><span aria-hidden="true">◇</span> {$_('places.files')}</button>{/if}
				{#if discussionAvailable}<button type="button" class:active={discussionActive} aria-current={discussionActive ? 'page' : undefined} onclick={() => onDiscussionChange(true)}><span aria-hidden="true">◌</span> {$_('pw.discussion')}</button>{/if}
			</nav>
			<div class="project-tools">
				<select class="project-switch" value={selected.id} onchange={choose} aria-label={$_('pw.choose')}>
					{#each projects as project (project.id)}<option value={project.id}>{project.name}</option>{/each}
				</select>
				{#if discussionAvailable}<button type="button" class="project-bar-toggle" aria-pressed={$projectChannelBar} title={$_('pw.channel_bar')} aria-label={$_('pw.channel_bar')} onclick={toggleProjectChannelBar}>{$projectChannelBar ? '▴' : '▾'}</button>{/if}
			</div>
		</div>
		{#if discussionActive}<div class="discussion-intro"><strong>{$_('pw.discussion_title')}</strong><span>{$_('pw.discussion_desc')}</span></div>{/if}
		{#if !discussionActive}<div class="project-content">
			{#key selected.id}
				{#if tab === 'plan'}
					{#if selected.type === 'lore'}<ProjectCommitStrip channelId={selected.id} onOpen={() => openView('files')} />{/if}
					<SharedProjectBoard channelId={selected.id} />
				{:else if tab === 'schedule'}<ProjectSchedule channelId={selected.id} />
				{:else if tab === 'connect-ai' && $currentUser?.highestRole === 'owner'}<ProjectAIConnection channelId={selected.id} startOpen />
                {:else if tab === 'assistant'}<ProjectAssistant channelId={selected.id} />
                {:else if tab === 'connections' && connectionsEnabled}<ProjectConnections channelId={selected.id} />
				{:else if tab === 'wiki'}<WikiChannel channelId={selected.id} draftSurface="project" />
				{:else if selected.type === 'lore'}<LoreWorkspace />
				{:else}<SharedProjectBoard channelId={selected.id} />{/if}
			{/key}
		</div>{/if}
	{:else}
		<div class="project-empty"><h1>{$_('pw.no_project')}</h1><p>{$_('pw.no_project_desc')}</p><button type="button" onclick={() => window.dispatchEvent(new CustomEvent('wabi:create-channel', { detail: { type: 'planning' } }))}>{$_('pw.create')}</button></div>
	{/if}
</section>

<style>
	.project-workspace { flex:1; width:100%; height:100%; min-height:0; min-width:0; display:flex; flex-direction:column; color:var(--w-text); background:var(--w-bg2); }
	.project-workspace.discussion-active { flex:none; height:auto; }
	.project-nav-row { display:flex; align-items:center; justify-content:space-between; gap:1rem; padding:0 3.5rem 0 .75rem; border-bottom:1px solid var(--w-line); }
	.project-tabs { display:flex; align-items:center; gap:.25rem; min-width:0; overflow-x:auto; }
	.project-tabs button { position:relative; display:inline-flex; align-items:center; gap:.5rem; min-height:2.1rem; padding:.25rem .7rem .35rem; border:0; background:transparent; color:var(--w-mute); font:inherit; font-size:.85rem; font-weight:630; white-space:nowrap; cursor:pointer; }
	.project-tabs button span { font-size:1rem; opacity:.7; }
	.project-tabs button:hover, .project-tabs button.active { color:var(--w-text); }
	.project-tabs button.active::after { content:''; position:absolute; bottom:0; left:.65rem; right:.65rem; height:2px; border-radius:3px; background:var(--w-accent); box-shadow:0 0 12px color-mix(in srgb, var(--w-accent) 65%, transparent); }
	.project-sync-note { display:flex; align-items:center; gap:.4rem; color:var(--w-mute); font-size:.72rem; white-space:nowrap; }
	.project-sync-note span { color:#62d6a8; font-size:.5rem; }
	.project-content { flex:1; width:100%; min-height:0; min-width:0; }
	.project-content :global(.wiki-channel) { width:100%; min-width:0; }
	.discussion-intro { display:flex; align-items:baseline; gap:.75rem; padding:.8rem clamp(1rem, 3vw, 2.25rem); border-bottom:1px solid var(--w-line); background:color-mix(in srgb, var(--w-raise) 45%, var(--w-bg2)); }
	.discussion-intro strong { font-size:.84rem; }
	.discussion-intro span { color:var(--w-mute); font-size:.76rem; }
	.project-empty { max-width:40rem; margin:2rem auto; padding:1.25rem; }
	.project-empty button { padding:.6rem .9rem; border:1px solid var(--w-line-strong); border-radius:.5rem; background:var(--w-raise); color:var(--w-text); cursor:pointer; }
	@media (max-width:700px) { .project-switch { max-width:8rem; } .project-nav-row { padding-inline:.65rem; } .project-sync-note { display:none; } .discussion-intro { align-items:flex-start; flex-direction:column; gap:.15rem; padding-inline:1rem; } }
	.project-tools { display:flex; align-items:center; gap:.4rem; flex:none; }
	.project-switch { max-width:14rem; padding:.15rem .4rem; border:1px solid var(--w-line-strong); border-radius:.4rem; background:var(--w-raise); color:var(--w-text); font:inherit; font-size:.8rem; }
	.project-bar-toggle { border:0; background:transparent; color:var(--w-mute); cursor:pointer; padding:.2rem .45rem; }
	/* The project is already named in the row above: the repository toolbar is one thin line. */
	.project-content :global(.lore-workbench .lw-toolbar) { padding:2px 8px; }
	.project-content :global(.lore-workbench .lw-tool) { flex-direction:row; gap:6px; height:30px; min-width:0; }
	.project-content :global(.lore-workbench .lw-tool-badge) { position:static; }
	.project-content :global(.lore-workbench .lw-toolbar-title h1) { display:none; }
</style>
