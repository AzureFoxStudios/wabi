<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { currentChannel } from '$lib/socket-manager';
	import { getAuthToken } from '$lib/authSession';
	import { getServerUrl } from '$lib/serverUrl';
	import Icon from './ui/Icon.svelte';
	import Select from './ui/Select.svelte';

	type LookupKind = 'item' | 'job' | 'action' | 'quest' | 'status' | 'zone' | 'map' | 'market' | 'profile';
	interface LookupCard { id: string; kind: LookupKind; title: string; subtitle?: string; detail?: string; iconUrl?: string; link?: string; source: 'xivapi' | 'universalis' | 'fallback'; pinKey?: string; }
	interface RaidNote { id: string; title: string; body: string; phase?: string; createdAt: number; createdBy?: string; }
	interface WipeLogEntry { id: string; encounter: string; phase?: string; reason: string; createdAt: number; createdBy?: string; }
	interface PrepBoardTemplate { id: string; name: string; description?: string; notes: RaidNote[]; createdAt: number; createdBy?: string; }
	interface FfxivChannelState { channelId: string; pinnedCards: LookupCard[]; raidNotes: RaidNote[]; wipeLogs: WipeLogEntry[]; templates: PrepBoardTemplate[]; updatedAt: number; }

	const lookupKinds: Array<{ id: LookupKind; label: string }> = [
		{ id: 'item', label: $_('ffxiv.kind_item') }, { id: 'job', label: $_('ffxiv.kind_job') }, { id: 'action', label: $_('ffxiv.kind_action') },
		{ id: 'quest', label: $_('ffxiv.kind_quest') }, { id: 'status', label: $_('ffxiv.kind_status') }, { id: 'zone', label: $_('ffxiv.kind_zone') },
		{ id: 'map', label: $_('ffxiv.kind_map') }, { id: 'market', label: $_('ffxiv.kind_market') }, { id: 'profile', label: $_('ffxiv.kind_profile') }
	];

	let channelId = '';
	let state: FfxivChannelState | null = null;
	let cards: LookupCard[] = [];
	let searchKind: LookupKind = 'item';
	let searchQuery = '';
	let searchWorld = '';
	let searchDataCenter = '';
	let statusMessage = '';
	let isLoading = false;
	let isSubmitting = false;
	let noteTitle = '';
	let notePhase = '';
	let noteBody = '';
	let wipeEncounter = '';
	let wipePhase = '';
	let wipeReason = '';
	let templateName = '';
	let templateDescription = '';

	$: channelId = $currentChannel || '';
	$: if (channelId) void refreshState(); else { state = null; cards = []; statusMessage = $_('ffxiv.open_channel'); }

	function headers(): HeadersInit { const token = getAuthToken(); return token ? { Authorization: `Bearer ${token}` } : {}; }
	async function fetchJson(path: string, init: RequestInit = {}): Promise<any | null> {
		try {
			const response = await fetch(`${getServerUrl()}${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers || {}), ...headers() } });
			const payload = await response.json().catch(() => ({}));
			if (!response.ok) { statusMessage = typeof payload?.error === 'string' ? payload.error : $_('ffxiv.request_failed_status', { values: { status: response.status } }); return null; }
			return payload;
		} catch (error) { statusMessage = error instanceof Error ? error.message : $_('ffxiv.request_failed'); return null; }
	}
	async function refreshState(): Promise<void> { if (!channelId) return; isLoading = true; const payload = await fetchJson(`/api/plugins/runtime/ffxiv-super-addon/state?channelId=${encodeURIComponent(channelId)}`, { method: 'GET' }); if (payload?.state) state = payload.state as FfxivChannelState; isLoading = false; }
	async function search(): Promise<void> {
		if (!channelId || !searchQuery.trim()) return;
		isSubmitting = true; statusMessage = '';
		const payload = await fetchJson(`/api/plugins/runtime/ffxiv-super-addon/lookup`, { method: 'POST', body: JSON.stringify({ channelId, kind: searchKind, query: searchQuery, world: searchWorld || undefined, dataCenter: searchDataCenter || undefined }) });
		cards = Array.isArray(payload?.cards) ? payload.cards : [];
		if (cards.length === 0) statusMessage = $_('ffxiv.no_results');
		isSubmitting = false;
	}
	async function pinCard(card: LookupCard): Promise<void> { if (!channelId) return; isSubmitting = true; const payload = await fetchJson(`/api/plugins/runtime/ffxiv-super-addon/pin`, { method: 'POST', body: JSON.stringify({ channelId, card }) }); if (payload?.state) state = payload.state as FfxivChannelState; isSubmitting = false; }
	async function unpinCard(cardId: string): Promise<void> { if (!channelId) return; isSubmitting = true; const payload = await fetchJson(`/api/plugins/runtime/ffxiv-super-addon/unpin`, { method: 'POST', body: JSON.stringify({ channelId, cardId }) }); if (payload?.state) state = payload.state as FfxivChannelState; isSubmitting = false; }
	async function addNote(): Promise<void> { if (!channelId || !noteTitle.trim() || !noteBody.trim()) return; isSubmitting = true; const payload = await fetchJson(`/api/plugins/runtime/ffxiv-super-addon/note`, { method: 'POST', body: JSON.stringify({ channelId, title: noteTitle, phase: notePhase, body: noteBody }) }); if (payload?.state) state = payload.state as FfxivChannelState; noteTitle = ''; notePhase = ''; noteBody = ''; isSubmitting = false; }
	async function addWipe(): Promise<void> { if (!channelId || !wipeEncounter.trim() || !wipeReason.trim()) return; isSubmitting = true; const payload = await fetchJson(`/api/plugins/runtime/ffxiv-super-addon/wipe`, { method: 'POST', body: JSON.stringify({ channelId, encounter: wipeEncounter, phase: wipePhase, reason: wipeReason }) }); if (payload?.state) state = payload.state as FfxivChannelState; wipeEncounter = ''; wipePhase = ''; wipeReason = ''; isSubmitting = false; }
	async function saveTemplate(): Promise<void> { if (!channelId || !templateName.trim()) return; isSubmitting = true; const payload = await fetchJson(`/api/plugins/runtime/ffxiv-super-addon/template`, { method: 'POST', body: JSON.stringify({ channelId, name: templateName, description: templateDescription, notes: state?.raidNotes || [] }) }); if (payload?.state) state = payload.state as FfxivChannelState; templateName = ''; templateDescription = ''; isSubmitting = false; }
	function formatTime(timestamp: number): string { return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(timestamp); }
	onMount(() => { void refreshState(); });

	/** Which of the three forms is open: writing is the rare thing here, reading is the common one. */
	let writing: 'note' | 'wipe' | 'template' | null = null;
	$: ready = Boolean(channelId) && !isSubmitting;
</script>

{#snippet card(item: LookupCard, pinned: boolean)}
	<li class="card">
		{#if item.iconUrl}<img src={item.iconUrl} alt="" loading="lazy" />{/if}
		<div class="words">
			<strong>{item.title}</strong>
			<small>{lookupKinds.find((kind) => kind.id === item.kind)?.label ?? item.kind}{item.subtitle ? ` · ${item.subtitle}` : ''}</small>
			{#if item.detail}<p>{item.detail}</p>{/if}
			{#if item.link && !pinned}<a href={item.link} target="_blank" rel="noreferrer">{$_('ffxiv.open_source')}</a>{/if}
		</div>
		{#if pinned}
			<button type="button" class="w-ibtn w-ibtn--sm" title={$_('ffxiv.unpin')} aria-label="{$_('ffxiv.unpin')}: {item.title}" on:click={() => unpinCard(item.id)} disabled={isSubmitting}><Icon name="x" size={16} /></button>
		{:else}
			<button type="button" class="w-ibtn w-ibtn--sm" title={$_('ffxiv.pin')} aria-label="{$_('ffxiv.pin')}: {item.title}" on:click={() => pinCard(item)} disabled={!ready}><Icon name="pin" size={16} /></button>
		{/if}
	</li>
{/snippet}

{#snippet sectionHead(title: string, count: number, form: 'note' | 'wipe' | 'template', add: string)}
	<div class="section-head">
		<h4 class="w-kicker">{title}</h4>
		<span class="w-count">{count}</span>
		<button type="button" class="w-ibtn w-ibtn--sm" aria-expanded={writing === form} aria-label={add} title={add} on:click={() => (writing = writing === form ? null : form)}><Icon name={writing === form ? 'x' : 'plus'} size={16} /></button>
	</div>
{/snippet}

<div class="ffxiv">
	<form class="search" on:submit|preventDefault={search}>
		<label class="w-field w-field--chrome"><Icon name="search" size={16} /><input type="search" bind:value={searchQuery} placeholder={$_('ffxiv.query_placeholder')} aria-label={$_('ffxiv.query_label')} /></label>
		<div class="row">
			<Select label={$_('ffxiv.kind_label')} options={lookupKinds.map(({ id, label }) => ({ value: id, label }))} value={searchKind} onchange={(kind) => (searchKind = kind as LookupKind)} />
			<button type="submit" class="w-btn w-btn--sm" disabled={!ready || isLoading || !searchQuery.trim()}>{$_('ffxiv.search')}</button>
			<button type="button" class="w-ibtn w-ibtn--sm" title={$_('ffxiv.refresh')} aria-label={$_('ffxiv.refresh')} on:click={refreshState} disabled={isLoading || !channelId}><Icon name="refresh" size={16} /></button>
		</div>
		{#if searchKind === 'market' || searchKind === 'profile'}
			<div class="row pair">
				<input class="w-field w-field--chrome" bind:value={searchWorld} placeholder={$_('ffxiv.world_label')} aria-label={$_('ffxiv.world_label')} />
				<input class="w-field w-field--chrome" bind:value={searchDataCenter} placeholder={$_('ffxiv.dc_label')} aria-label={$_('ffxiv.dc_label')} />
			</div>
		{/if}
		{#if statusMessage}<p class="status" role="status">{statusMessage}</p>{/if}
	</form>

	{#if cards.length}
		<section>
			<div class="section-head"><h4 class="w-kicker">{$_('ffxiv.results')}</h4><span class="w-count">{cards.length}</span></div>
			<ul>{#each cards as item (item.id)}{@render card(item, false)}{/each}</ul>
		</section>
	{/if}

	<section>
		<div class="section-head"><h4 class="w-kicker">{$_('ffxiv.pinned')}</h4><span class="w-count">{state?.pinnedCards.length || 0}</span></div>
		{#if state?.pinnedCards?.length}
			<ul>{#each state.pinnedCards as item (item.id)}{@render card(item, true)}{/each}</ul>
		{:else}<p class="none">{$_('ffxiv.pinned_empty')}</p>{/if}
	</section>

	<section>
		{@render sectionHead($_('ffxiv.raid_notes'), state?.raidNotes.length || 0, 'note', $_('ffxiv.add_note'))}
		{#if writing === 'note'}
			<form class="write" on:submit|preventDefault={addNote}>
				<input class="w-field" bind:value={noteTitle} placeholder={$_('ffxiv.phase_title')} aria-label={$_('ffxiv.phase_title')} />
				<input class="w-field" bind:value={notePhase} placeholder={$_('ffxiv.phase_mechanic')} aria-label={$_('ffxiv.phase_mechanic')} />
				<textarea class="w-field" bind:value={noteBody} placeholder={$_('ffxiv.note_body')} aria-label={$_('ffxiv.note_body')} rows="4"></textarea>
				<button type="submit" class="w-btn w-btn--sm" disabled={!ready || !noteTitle.trim() || !noteBody.trim()}>{$_('ffxiv.add_note')}</button>
			</form>
		{/if}
		<ul>
			{#each (state?.raidNotes ?? []).slice().reverse() as note (note.id)}
				<li class="entry"><strong>{note.title}</strong><small>{note.phase ? `${note.phase} · ` : ''}{formatTime(note.createdAt)}</small><p>{note.body}</p></li>
			{/each}
		</ul>
	</section>

	<section>
		{@render sectionHead($_('ffxiv.wipe_log'), state?.wipeLogs.length || 0, 'wipe', $_('ffxiv.log_wipe'))}
		{#if writing === 'wipe'}
			<form class="write" on:submit|preventDefault={addWipe}>
				<input class="w-field" bind:value={wipeEncounter} placeholder={$_('ffxiv.encounter_name')} aria-label={$_('ffxiv.encounter_name')} />
				<input class="w-field" bind:value={wipePhase} placeholder={$_('ffxiv.phase')} aria-label={$_('ffxiv.phase')} />
				<textarea class="w-field" bind:value={wipeReason} placeholder={$_('ffxiv.what_happened')} aria-label={$_('ffxiv.what_happened')} rows="4"></textarea>
				<button type="submit" class="w-btn w-btn--sm" disabled={!ready || !wipeEncounter.trim() || !wipeReason.trim()}>{$_('ffxiv.log_wipe')}</button>
			</form>
		{/if}
		<ul>
			{#each (state?.wipeLogs ?? []).slice().reverse() as wipe (wipe.id)}
				<li class="entry"><strong>{wipe.encounter}</strong><small>{wipe.phase ? `${wipe.phase} · ` : ''}{formatTime(wipe.createdAt)}</small><p>{wipe.reason}</p></li>
			{/each}
		</ul>
	</section>

	<section>
		{@render sectionHead($_('ffxiv.prep_templates'), state?.templates.length || 0, 'template', $_('ffxiv.save_template'))}
		{#if writing === 'template'}
			<form class="write" on:submit|preventDefault={saveTemplate}>
				<input class="w-field" bind:value={templateName} placeholder={$_('ffxiv.template_name')} aria-label={$_('ffxiv.template_name')} />
				<input class="w-field" bind:value={templateDescription} placeholder={$_('ffxiv.description')} aria-label={$_('ffxiv.description')} />
				<button type="submit" class="w-btn w-btn--sm" disabled={!ready || !templateName.trim()}>{$_('ffxiv.save_template')}</button>
			</form>
		{/if}
		<ul>
			{#each (state?.templates ?? []).slice().reverse() as template (template.id)}
				<li class="entry"><strong>{template.name}</strong><small>{$_('ffxiv.count_notes', { values: { count: template.notes.length } })} · {formatTime(template.createdAt)}</small>{#if template.description}<p>{template.description}</p>{/if}</li>
			{/each}
		</ul>
	</section>
</div>

<style>
	.ffxiv {
		display: flex;
		flex-direction: column;
		gap: 20px;
		height: 100%;
		padding: 12px var(--w-gutter, 16px) 24px;
		overflow-y: auto;
	}
	.search,
	.write {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.write {
		padding: 10px 0 12px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.write .w-btn {
		align-self: flex-start;
	}
	.row {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.pair > * {
		flex: 1;
	}
	.section-head {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 32px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.section-head h4 {
		margin: 0;
	}
	.section-head .w-ibtn {
		margin-left: auto;
	}
	ul {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	li {
		padding: 10px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.card {
		display: flex;
		align-items: flex-start;
		gap: 10px;
	}
	.card img {
		width: 36px;
		height: 36px;
		border-radius: var(--radius-sm);
	}
	.words {
		display: flex;
		flex: 1;
		flex-direction: column;
		min-width: 0;
	}
	strong {
		display: block;
		color: var(--w-text);
		font: var(--w-t-label);
	}
	small {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	p {
		margin: 4px 0 0;
		color: var(--w-text);
		font: var(--w-t-small);
		overflow-wrap: anywhere;
		white-space: pre-line;
	}
	.status,
	.none {
		margin: 0;
		color: var(--w-mute);
	}
	.none {
		padding: 10px 0;
	}
	a {
		align-self: flex-start;
		margin-top: 4px;
		color: var(--w-accent);
		font: var(--w-t-small);
	}
</style>
