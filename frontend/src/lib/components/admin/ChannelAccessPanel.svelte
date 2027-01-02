<script lang="ts">
	import { _ } from '$lib/i18n';
	import { activeServerUrl, getServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { channels, currentUser, type Channel } from '$lib/socket';
	import { createChannel, deleteChannel, updateChannelSettings, type CreateableChannelType } from '$lib/channelStore';
	import { getChannelTypeLabelKey } from '$lib/channelTypes';
	import { accessWords, hasChannelGate, isChatLikeKind, OPEN_TO_ALL, roomAccess } from '../sidebar/channelSettingsModel';
	import { listedRoles, refreshRoleHolders } from '$lib/serverRoles';
	import RoleAccessPicker from '../sidebar/RoleAccessPicker.svelte';
	import { channelNoun, deleteConfirmCopy, deletedRoomWords, holdsProject, roomsBelow } from '../sidebar/channelSidebarHelpers';
	import type { AdminChannelEntry } from '$lib/adminChannelNavigation';
	import ChannelSettingsModal from '../sidebar/ChannelSettingsModal.svelte';
	import { loadServerAiSpaces, spaceWord, type ServerAiSpaces } from '$lib/aiSpaceChoice';
	import { watchAiSpaces } from '$lib/aiSpaceEvents';
	import { aiCanUse, connectedServerAis } from '$lib/aiConnections';
	import { hasAddonCapability } from '$lib/addonInventory';
	import { roomRetention } from '$lib/retentionDisplay';
	import { retentionFact } from '$lib/privacy/privacyState';

	let { customChannels, onOpenChannel }: { customChannels?: AdminChannelEntry[]; onOpenChannel?: (channelId: string) => boolean } = $props();

	/** The server's answer: the lowest rank and the roles that open each room. */
	let gates: { minRoles?: Record<string, string>; roleIds?: Record<string, string[]> } = $state.raw({});
	/** Read-only here: a room's own settings are the one place that changes it. */
	let aiSpaces: ServerAiSpaces = $state({ state: 'unknown' });
	let loading = $state(true);
	let error = $state('');
	let saved = $state('');
	let editing = $state<Channel | null>(null);
	let editingAccess = $state(false);
	let confirmDelete = $state<Channel | null>(null);
	let deleting = $state(false);
	const deleteCopy = $derived(confirmDelete && deleteConfirmCopy(channelNoun(confirmDelete.type), confirmDelete.name, roomsBelow($channels, confirmDelete.id), $_, holdsProject($channels, confirmDelete.id)));

	// New channel
	let newName = $state('');
	let newType = $state<CreateableChannelType>('text');
	let newAccess = $state.raw(OPEN_TO_ALL);
	let creating = $state(false);
	let ais = $state.raw<string[]>([]), letAiIn = $state(false);
	/** A Project keeps versioned files when the Lore add-on is on, unless unticked here. */
	let loreAvailable = $state(false), withFiles = $state(true);

	const TYPES: CreateableChannelType[] = ['text', 'announcement', 'voice', 'forum', 'gallery', 'wiki', 'stage', 'planning'];
	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const isStaff = $derived(['owner', 'admin'].includes($currentUser?.highestRole || ''));
	const ordinary = $derived(
		(customChannels ?? $channels).flatMap((entry) => {
			const full = $channels.find((channel) => channel.id === entry.id);
			return full && !['dm', 'group', 'category', 'reception'].includes(String(full.type)) ? [full] : [];
		})
	);

	const whoOpens = (channelId: string) => accessWords(roomAccess(gates, channelId), $listedRoles, $_);
	/** Said where the room's own settings say it too: for a room with a chat, once the server has told. */
	function retentionLabel(channel: Channel): string {
		const kept = isChatLikeKind(channel.type) ? roomRetention(channel) : null;
		if (kept === 'forever') return $_('channel_access.retention_forever');
		if (kept === 'live') return $_('channel_access.retention_live');
		return retentionFact(kept, $_) ?? '—';
	}

	async function request(path: string, init: RequestInit = {}, server = $activeServerUrl) {
		const token = getAuthToken(server);
		if (!token) throw new Error($_('channel_access.sign_in_again'));
		const response = await fetch(`${server}/api/server-center${path}`, {
			...init, credentials: 'include',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) }
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(data.error || $_('channel_access.request_failed', { values: { status: response.status } }));
		return data;
	}
	async function refresh(server = $activeServerUrl) {
		loading = true; error = '';
		try { const data = await request('/channel-gates', {}, server); if (server === $activeServerUrl) gates = data; }
		catch (cause) { if (server === $activeServerUrl) error = cause instanceof Error ? cause.message : $_('channel_access.load_failed'); }
		finally { if (server === $activeServerUrl) loading = false; }
	}
	/** Quietly, after a change: the list stays as it is until the answer is there. */
	async function refreshGates(server = $activeServerUrl) {
		try { const data = await request('/channel-gates', {}, server); if (server === $activeServerUrl) gates = data; } catch { /* the next look at this page asks again */ }
	}
	let aiTicket = 0;
	async function refreshAiSpaces(server = $activeServerUrl) {
		const mine = ++aiTicket;
		const token = getAuthToken(server);
		if (!token) return;
		try { const answer = await loadServerAiSpaces({ server, token }); if (mine === aiTicket && server === $activeServerUrl) aiSpaces = answer; }
		catch { if (mine === aiTicket && server === $activeServerUrl) aiSpaces = { state: 'unknown' }; }
	}
	function aiWord(channelId: string): string {
		if (aiSpaces.state === 'unreadable') return spaceWord($_, 'human');
		const room = aiSpaces.state === 'ready' ? aiSpaces.rooms[channelId] : undefined;
		return room ? spaceWord($_, room.effective) : '—';
	}
	function edit(channel: Channel, access = false) { editingAccess = access; editing = channel; }
	async function submitCreate() {
		const name = newName.trim();
		if (!name || creating) return;
		creating = true; error = ''; saved = '';
		const type = newType === 'planning' && loreAvailable && withFiles ? 'lore' : newType;
		try {
			const id = await createChannel(name, undefined, type, undefined, undefined, undefined, letAiIn && ais.length && aiCanUse(type) ? { refused: (why) => (error = why) } : undefined, hasChannelGate(type) ? { ...newAccess, ignored: () => { error = $_('cch.access_ignored'); } } : undefined);
			if (!id) throw new Error($_('channel_access.no_create'));
			void refreshGates();
			newName = ''; letAiIn = false; newAccess = OPEN_TO_ALL; withFiles = true;
			saved = $_('channel_access.created', { values: { name } });
		} catch (cause) { error = cause instanceof Error ? cause.message : $_('channel_access.create_failed'); }
		finally { creating = false; }
	}
	async function confirmRemoval() {
		if (!confirmDelete || deleting) return;
		deleting = true; error = '';
		try {
			const name = confirmDelete.name;
			const words = deletedRoomWords(await deleteChannel(confirmDelete.id), $_);
			saved = [$_('channel_access.deleted', { values: { name } }), words].filter(Boolean).join(' ');
			confirmDelete = null;
		}
		catch (cause) { error = cause instanceof Error ? cause.message : $_('channel_access.delete_failed'); }
		finally { deleting = false; }
	}
	async function saveSettings(event: CustomEvent<{ channelId: string; updates: Parameters<typeof updateChannelSettings>[1] }>) {
		const server = $activeServerUrl;
		editing = null; saved = '';
		void refreshGates();
		if (await updateChannelSettings(event.detail.channelId, event.detail.updates) && server === $activeServerUrl) saved = $_('channel_access.settings_saved');
	}
	function requestDelete(event: CustomEvent<{ channel: Channel }>) { editing = null; confirmDelete = event.detail.channel; }

	$effect(() => { const server = $activeServerUrl; gates = {}; loading = true; saved = ''; void refreshRoleHolders(); void refresh(server); });
	$effect(() => {
		const server = $activeServerUrl; let current = true;
		ais = []; letAiIn = false; loreAvailable = false;
		void hasAddonCapability('lore').then((on) => { if (current) loreAvailable = on; });
		if (isOwner) void connectedServerAis(getServerUrl(), getAuthToken(server)).then((names) => { if (current) ais = names; });
		return () => { current = false; };
	});
	$effect(() => { const server = $activeServerUrl; aiSpaces = { state: 'unknown' }; return watchAiSpaces(() => void refreshAiSpaces(server)); });
</script>

<section class="channels-center" aria-labelledby="channels-center-title">
	<header class="cc-head">
		<div>
			<h3 id="channels-center-title">{$_('channel_access.heading')}</h3>
			<p>{$_('channel_access.intro')}</p>
		</div>
		<span class="cc-count">{$_('channel_access.count_rooms', { values: { count: ordinary.length } })}</span>
	</header>

	{#if error}<p class="cc-note cc-error" role="alert">{error}</p>{/if}
	{#if saved}<p class="cc-note" role="status">{saved}</p>{/if}

	{#if isStaff}
		<form class="cc-create" onsubmit={(event) => { event.preventDefault(); void submitCreate(); }}>
			<label class="cc-field"><span>{$_('channel_access.new_channel')}</span>
				<input class="w-field" bind:value={newName} placeholder="channel-name" maxlength="64" aria-label={$_('channel_access.name_label')} />
			</label>
			<label class="cc-field cc-type"><span>{$_('channel_access.type')}</span>
				<select class="w-field" bind:value={newType} aria-label={$_('channel_access.type_label')}>
					{#each TYPES as type}<option value={type}>{$_(getChannelTypeLabelKey(type))}</option>{/each}
				</select>
			</label>
			{#if newType === 'announcement'}<p class="cc-kind-hint">{$_('cch.hint_announcement')}</p>{/if}
			{#if hasChannelGate(newType)}
				<div class="cc-field cc-who"><span>{$_('channel_access.col_who')}</span>
					<RoleAccessPicker access={newAccess} label={$_('channel_access.col_who')} onchange={(next) => (newAccess = next)} />
				</div>
			{/if}
			{#if newType === 'planning' && loreAvailable}<label class="w-choice cc-files"><input class="w-check" type="checkbox" bind:checked={withFiles} /><span>{$_('cch.with_files')}</span></label>{/if}
			{#if ais.length && aiCanUse(newType)}<label class="w-choice"><input class="w-check" type="checkbox" bind:checked={letAiIn} /><span>{$_('cch.ai', { values: { names: ais.map((name) => `@${name}`).join(', ') } })}</span></label>{/if}
			<button type="submit" class="w-btn w-btn--primary" disabled={!newName.trim() || creating}>{creating ? $_('channel_access.creating') : $_('channel_access.create')}</button>
		</form>
	{/if}

	{#if loading}
		<p class="cc-empty">{$_('channel_access.loading')}</p>
	{:else if ordinary.length === 0}
		<p class="cc-empty">{$_('channel_access.empty')}</p>
	{:else}
		<div class="cc-table" role="table" aria-label={$_('channel_access.table_label')}>
			<div class="cc-row cc-row--head" role="row">
				<span role="columnheader">{$_('channel_access.col_room')}</span><span role="columnheader">{$_('channel_access.col_kind')}</span><span role="columnheader">{$_('channel_access.col_messages')}</span><span role="columnheader">{$_('ai_space.col')}</span><span role="columnheader">{$_('channel_access.col_who')}</span><span role="columnheader"></span>
			</div>
			{#each ordinary as channel (channel.id)}
				<div class="cc-row" role="row">
					<span class="cc-name" role="cell"><b>#{channel.name}</b>{#if channel.description}<small>{channel.description}</small>{/if}</span>
					<span class="w-mono cc-kind" role="cell">{$_(getChannelTypeLabelKey(channel.type as any))}</span>
					<span class="w-mono cc-ret" role="cell">{retentionLabel(channel)}</span>
					<span class="cc-ai" role="cell">{aiWord(channel.id)}</span>
					<span role="cell">
						{#if isStaff}<button type="button" class="cc-access" aria-label={$_('channel_access.change_who', { values: { name: channel.name, who: whoOpens(channel.id) } })} onclick={() => edit(channel, true)}>{whoOpens(channel.id)}</button>{:else}{whoOpens(channel.id)}{/if}
					</span>
					<span class="cc-actions" role="cell">
						{#if onOpenChannel}<button type="button" class="w-btn w-btn--quiet" onclick={() => onOpenChannel?.(channel.id)}>{$_('channel_access.open')}</button>{/if}
						{#if isStaff}<button type="button" class="w-btn" onclick={() => edit(channel)}>{$_('channel_access.edit')}</button>{/if}
					</span>
				</div>
			{/each}
		</div>
	{/if}
</section>

{#if editing}
	<ChannelSettingsModal channel={editing} startTab={editingAccess ? 'permissions' : 'general'} canTogglePersistMessages={isOwner} canManageVoiceSettings={isStaff} canSetOwnerOnlySpeakers={isOwner} on:save={saveSettings} on:delete={requestDelete} on:close={() => (editing = null)} />
{/if}

{#if deleteCopy}
	<div class="cc-confirm" role="alertdialog" aria-modal="true" aria-labelledby="cc-del-title">
		<div class="cc-confirm-card">
			<h4 id="cc-del-title">{deleteCopy.title}</h4>
			<p>{deleteCopy.message}</p>
			<div class="cc-confirm-actions">
				<button type="button" class="w-btn" onclick={() => (confirmDelete = null)} disabled={deleting}>{$_('channel_access.cancel')}</button>
				<button type="button" class="w-btn w-btn--danger" onclick={() => void confirmRemoval()} disabled={deleting}>{deleting ? $_('channel_access.deleting') : deleteCopy.confirm}</button>
			</div>
		</div>
	</div>
{/if}

<style>
	.channels-center { padding: 24px 0; border-top: var(--w-bw) solid var(--w-line); }
	.cc-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 14px; }
	h3 { margin: 0; font: 600 calc(22px * var(--w-fs, 1))/1.2 var(--w-serif); color: var(--w-text); }
	.cc-head p { margin: 4px 0 0; font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-mute); }
	.cc-count { font: 500 calc(12px * var(--w-fs, 1)) var(--w-mono); color: var(--w-faint); white-space: nowrap; }
	.cc-note { margin: 0 0 12px; padding: 8px 12px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg); font: 500 calc(13px * var(--w-fs, 1)) var(--w-sans); color: var(--w-mute); }
	.cc-error { border-color: color-mix(in srgb, var(--w-danger) 60%, transparent); color: var(--w-danger); }
	.cc-create { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; padding-bottom: 20px; }
	.cc-field { display: grid; gap: 4px; flex: 1 1 200px; font: 600 calc(11.5px * var(--w-fs, 1)) var(--w-mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--w-faint); }
	.cc-field.cc-type { flex: 0 1 180px; }
	.cc-field.cc-who { flex: 1 1 260px; text-transform: none; letter-spacing: 0; }
	.cc-who > span { text-transform: uppercase; letter-spacing: 0.08em; }
	.cc-access { padding: 6px 0; border: 0; background: none; color: var(--w-text); font: 400 calc(13px * var(--w-fs, 1)) var(--w-sans); text-align: left; text-decoration: underline; text-decoration-color: var(--w-line-strong); text-underline-offset: 3px; cursor: pointer; }
	.cc-access:hover { text-decoration-color: currentColor; }
	.cc-empty { color: var(--w-mute); font: 400 calc(14px * var(--w-fs, 1)) var(--w-sans); }
	.cc-table { overflow-x: auto; }
	.cc-row { display: grid; grid-template-columns: minmax(160px, 2fr) 90px 110px 110px minmax(180px, 1.4fr) 130px; gap: 12px; align-items: center; padding: 10px 0; border-top: var(--w-bw, 1px) solid var(--w-line); min-width: 840px; }
	.cc-row--head { border-top: 0; padding-top: 0; font: 600 calc(11px * var(--w-fs, 1)) var(--w-mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--w-faint); }
	.cc-name { display: grid; gap: 2px; min-width: 0; }
	.cc-name b { font: 600 calc(14.5px * var(--w-fs, 1)) var(--w-sans); color: var(--w-text); }
	.cc-name small { font: 400 calc(12.5px * var(--w-fs, 1)) var(--w-sans); color: var(--w-mute); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.cc-kind, .cc-ret { font-size: calc(12px * var(--w-fs, 1)); color: var(--w-mute); }
	.cc-ai { font: 400 calc(13px * var(--w-fs, 1)) var(--w-sans); color: var(--w-mute); }
	.cc-actions { display: flex; gap: 6px; justify-content: flex-end; }
	.cc-confirm { position: fixed; inset: 0; z-index: 2300; display: grid; place-items: center; background: color-mix(in srgb, var(--w-sink) 78%, transparent); }
	.cc-confirm-card { width: min(420px, 92vw); padding: 20px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: calc(14px * var(--w-rs, 1)); background: var(--w-bg); box-shadow: var(--w-shadow); }
	.cc-confirm-card h4 { margin: 0 0 6px; font: 600 calc(18px * var(--w-fs, 1)) var(--w-serif); color: var(--w-text); }
	.cc-confirm-card p { margin: 0 0 16px; font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-mute); }
	.cc-confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }
</style>
