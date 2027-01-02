<!--
	The office host (design contract §8.8): loads Documents, Sheets or Present into center stage.

	No bands above the tool: turning Sheets or Present off lives in the editor's ⋯ (with a confirm)
	and in Settings › Add-ons; the server's sharing policy lives in Settings › Admin. While a tool
	loads, the 2px line sits under the masthead with a library skeleton. When Sheets or Present is
	off on this device, a centered card explains the add-on with its facts.
-->
<script lang="ts">
	import { onMount, type Component } from 'svelte';
	import { notebookOwner } from '$lib/notes/scope';
	import { hydrateWorkspaceAddons, setWorkspaceAddonEnabled, workspaceAddonEnabled } from './addonState';
	import type { Tool } from './bridge';
	import FileExportNotice from './FileExportNotice.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Skeleton from '$lib/components/ui/Skeleton.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import { _ } from '$lib/i18n';
	import './workspace.css';

	let { tool }: { tool: Tool } = $props();
	let WorkspaceComponent = $state<Component | null>(null);
	let ready = $state(false), available = $state(true), loading = $state(false), error = $state(''), enabling = $state(false);
	let requestGeneration = 0;
	let loadedTool = $state<Tool | null>(null), loadedScope = $state<string | null>(null);
	const enabled = $derived(tool === 'sheets' || tool === 'present' ? $workspaceAddonEnabled[tool] : true);
	const scopeKey = $derived($notebookOwner.owner?.scopeId || 'waiting-for-account');

	const ICON: Record<Tool, IconName> = { documents: 'file', sheets: 'sheet', present: 'present', audience: 'present' };
	const place = $derived(tool in ICON ? tool : 'documents'), icon = $derived(ICON[place]);
	const name = $derived($_(place === 'audience' ? 'office.gate.audience' : `places.${place}`));
	const values = $derived({ tool: name });

	async function load(selected: Tool, generation: number, identity: string) {
		WorkspaceComponent = null; loadedTool = null; loadedScope = null; loading = true; error = ''; available = true;
		try {
			if (selected === 'sheets' || selected === 'present') {
				const entry = selected === 'sheets' ? await import('@wabi/workspace-sheets') : await import('@wabi/workspace-present');
				if (generation !== requestGeneration) return;
				available = entry.available;
				if (!entry.available || !enabled) return;
				const module = await entry.loadWorkspace();
				if (generation === requestGeneration) { loadedTool = selected; loadedScope = identity; WorkspaceComponent = module.default; }
			} else {
				const module = selected === 'documents' ? await import('./DocumentsWorkspace.svelte') : await import('./AudienceWorkspace.svelte');
				if (generation === requestGeneration) { loadedTool = selected; loadedScope = identity; WorkspaceComponent = module.default; }
			}
		} catch (e) {
			if (generation === requestGeneration) error = e instanceof Error ? e.message : String(e);
		} finally {
			if (generation === requestGeneration) loading = false;
		}
	}
	$effect(() => {
		const selected = tool;
		const permitted = enabled;
		const identity = scopeKey;
		if (ready) { permitted; identity; void load(selected, ++requestGeneration, identity); }
	});
	async function enable() {
		if (tool !== 'sheets' && tool !== 'present') return;
		enabling = true;
		try { error = ''; await setWorkspaceAddonEnabled(tool, true); }
		catch (e) { error = e instanceof Error ? e.message : String(e); }
		finally { enabling = false; }
	}
	function retry() {
		error = '';
		void load(tool, ++requestGeneration, scopeKey);
	}
	onMount(() => {
		let live = true;
		void hydrateWorkspaceAddons().catch((e) => (error = e.message)).finally(() => { if (live) ready = true; });
		return () => { live = false; requestGeneration++; };
	});

	const opening = $derived((loading || !ready) && !error);
</script>

<section class="workspace-host" data-workspace-tool={tool}>
	<FileExportNotice />
	<LoadLine active={opening} label={$_('office.gate.opening', { values })} class="workspace-host__line" />
	{#if error}
		<div class="workspace-host__notice">
			<Notice title={$_('office.gate.failed', { values })} text={$_('office.gate.failed_text')} onretry={retry} {error} />
		</div>
	{/if}
	{#if !available}
		<div class="workspace-gate">
			<div class="workspace-gate__card">
				<span class="workspace-gate__disc" aria-hidden="true"><Icon name={icon} size={20} /></span>
				<p class="w-kicker workspace-gate__kicker">{$_('office.gate.optional')} · {$_('maturity.preview')}</p>
				<h2 class="workspace-gate__title">{$_('office.gate.missing_title', { values })}</h2>
				<p class="workspace-gate__text">{$_('office.gate.missing_text')}</p>
			</div>
		</div>
	{:else if !enabled}
		<div class="workspace-gate">
			<div class="workspace-gate__card">
				<span class="workspace-gate__disc" aria-hidden="true"><Icon name={icon} size={20} /></span>
				<p class="w-kicker workspace-gate__kicker">{$_('office.gate.optional')} · {$_('maturity.preview')}</p>
				<h2 class="workspace-gate__title">{name}</h2>
				<p class="workspace-gate__does">{$_(`office.gate.does_${place}`)}</p>
				<p class="workspace-gate__text">{$_('office.gate.off')}</p>
				<button type="button" class="w-btn w-btn--primary workspace-gate__action" disabled={enabling} onclick={() => void enable()}>{enabling ? $_('office.gate.turning_on', { values }) : $_('office.gate.turn_on', { values })}</button>
			</div>
		</div>
	{:else if WorkspaceComponent && loadedTool === tool && loadedScope === scopeKey}
		{#key `${tool}:${scopeKey}`}<div class="workspace-host-body"><WorkspaceComponent /></div>{/key}
	{:else if opening}
		<div class="workspace-library workspace-library--loading">
			<div class="workspace-library__column">
				<header class="workspace-library__head"><h1 class="workspace-library__title">{name}</h1></header>
				<Skeleton variant="card" rows={4} label={$_('office.gate.opening', { values })} class="workspace-library__skeleton" />
			</div>
		</div>
	{/if}
</section>
