<script lang="ts">
	import { _ } from '$lib/i18n';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { channels } from '$lib/socket';
	import { normalizeListedRoles, refreshRoleHolders } from '$lib/serverRoles';
	import { channelAccessPolicyVersion } from '$lib/channelAccessPolicyVersion';
	import StaffPeerActionsRow from './StaffPeerActionsRow.svelte';

	type CommunityRole = { id: string; name: string; description: string; selfAssignable: boolean; hidden: boolean };
	/** As the server counts them. */
	const MAX_ROLES = 256;
	/** The fixed staff ranks, shown at the top of the one list (read-only here). */
	let { staffRanks = [], showStaffPeerRow = true, ondirtychange, onsaved }: {
		staffRanks?: string[];
		/** Off in the owner's first-time set-up, which has that rule in its Admins part. */
		showStaffPeerRow?: boolean;
		ondirtychange?: (dirty: boolean) => void;
		onsaved?: () => void;
	} = $props();
	let roles: CommunityRole[] = $state([]);
	let channelRoles: Record<string, string> = $state({});
	let revision = $state(0);
	let loading = $state(true);
	let saving = $state(false);
	let error = $state('');
	/** The error came from Save, so it belongs beside that button. */
	let saveFailed = $state(false);
	let saved = $state('');
	/** Unsaved edits on this screen: a change made elsewhere must not replace them. */
	let dirty = $state(false);
	$effect(() => { ondirtychange?.(dirty); });
	const rooms = $derived($channels.filter(channel => !['dm', 'group', 'reception'].includes(channel.type)));

	async function request(path: string, init: RequestInit = {}, server = $activeServerUrl) {
		const token = getAuthToken(server);
		if (!token) throw new Error($_('community_roles.sign_in_again'));
		const response = await fetch(`${server}/api/server-center${path}`, {
			...init, credentials: 'include',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) }
		});
		const body = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(body.error || $_('community_roles.request_failed', { values: { status: response.status } }));
		return body;
	}

	async function refresh(server = $activeServerUrl) {
		loading = true; error = ''; saveFailed = false;
		try {
			const data = await request('/community-roles', {}, server);
			if (server !== $activeServerUrl) return;
			roles = normalizeListedRoles(data.roles);
			channelRoles = data.channelRoles ?? {};
			revision = data.revision ?? 0;
			dirty = false;
		} catch (cause) {
			if (server === $activeServerUrl) error = cause instanceof Error ? cause.message : $_('community_roles.load_failed');
		} finally { if (server === $activeServerUrl) loading = false; }
	}

	function addRole() {
		if (roles.length >= MAX_ROLES) return;
		const unique = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
		roles = [...roles, { id: `community-${unique}`, name: '', description: '', selfAssignable: false, hidden: false }];
		saved = ''; dirty = true;
	}
	function updateRole(id: string, field: 'name' | 'description', value: string) {
		roles = roles.map(role => role.id === id ? { ...role, [field]: value } : role);
		saved = ''; dirty = true;
	}
	function setSelfAssignable(id: string, value: boolean) {
		roles = roles.map(role => role.id === id ? { ...role, selfAssignable: value, hidden: value ? false : role.hidden } : role);
		saved = ''; dirty = true;
	}
	function setHidden(id: string, value: boolean) {
		roles = roles.map(role => role.id === id ? { ...role, hidden: value } : role);
		saved = ''; dirty = true;
	}
	function removeRole(id: string) {
		roles = roles.filter(role => role.id !== id);
		channelRoles = Object.fromEntries(Object.entries(channelRoles).filter(([, roleId]) => roleId !== id));
		saved = ''; dirty = true;
	}
	async function save() {
		const server = $activeServerUrl;
		saving = true; error = ''; saveFailed = false; saved = '';
		try {
			const data = await request('/community-roles', { method: 'PUT', body: JSON.stringify({
				expectedRevision: revision,
				roles: roles.map(role => ({ ...role, name: role.name.trim(), description: role.description.trim() })),
				// Every entry goes back, also for a room this app does not list yet: one that is left
				// out opens to everybody. The server drops the ones of deleted rooms.
				channelRoles: Object.fromEntries(Object.entries(channelRoles).filter(([, role]) => role))
			}) }, server);
			if (server !== $activeServerUrl) return;
			revision = data.revision;
			dirty = false;
			saved = $_('community_roles.saved');
			onsaved?.();
			void refreshRoleHolders();
		} catch (cause) {
			if (server !== $activeServerUrl) return;
			saveFailed = true;
			error = cause instanceof Error ? cause.message : $_('community_roles.save_failed');
		} finally { if (server === $activeServerUrl) saving = false; }
	}

	$effect(() => { const server = $activeServerUrl; roles = []; channelRoles = {}; saved = ''; void refresh(server); });
	// The list changed elsewhere and nothing is being edited here: take the new revision, so the
	// next save is not refused as stale. With unsaved edits the screen is left alone; a save then
	// gets the server's "reload before saving" and Reload is the person's choice.
	let seenPolicyVersion = $channelAccessPolicyVersion;
	$effect(() => {
		const version = $channelAccessPolicyVersion;
		if (version === seenPolicyVersion) return;
		seenPolicyVersion = version;
		if (!saving && !loading && !dirty) void refresh($activeServerUrl);
	});
</script>

<details class="community-roles" open>
	<summary><strong>{$_('community_roles.summary_title')}</strong><span>{$_('community_roles.summary_hint')}</span></summary>
	<p>{$_('community_roles.description')}</p>
	{#if error && !saveFailed}<p class="error" role="alert">{error}</p>{/if}
	{#if loading}<p>{$_('community_roles.loading')}</p>{:else}
		<div class="role-list">
			{#each staffRanks as rank (rank)}
				<div class="role-row role-row--fixed"><strong>{rank}</strong><span>{$_('community_roles.staff_rank_note')}</span></div>
			{/each}
			{#if showStaffPeerRow}<StaffPeerActionsRow />{/if}
			{#each roles as role (role.id)}
				<div class="role-row">
					<label>{$_('community_roles.role_name')}<input class="w-field" maxlength="40" value={role.name} oninput={event => updateRole(role.id, 'name', event.currentTarget.value)} placeholder={$_('community_roles.role_name_ph')} /></label>
					<label>{$_('community_roles.role_for')}<input class="w-field" maxlength="240" value={role.description} oninput={event => updateRole(role.id, 'description', event.currentTarget.value)} placeholder={$_('community_roles.role_for_ph')} /></label>
					<label class="self-pick"><input type="checkbox" checked={role.selfAssignable} onchange={event => setSelfAssignable(role.id, event.currentTarget.checked)} /><span>{$_('community_roles.self_pick')}</span></label>
					{#if !role.selfAssignable}<label class="self-pick hide-role"><input type="checkbox" checked={role.hidden} onchange={event => setHidden(role.id, event.currentTarget.checked)} /><span>{$_('community_roles.hidden')}</span></label>{/if}
					<button type="button" class="w-btn w-btn--quiet" onclick={() => removeRole(role.id)} aria-label={$_('community_roles.remove', { values: { name: role.name || $_('community_roles.new_role') } })}>{$_('community_roles.remove_btn')}</button>
				</div>
			{/each}
			<button type="button" class="w-btn add" onclick={addRole} disabled={roles.length >= MAX_ROLES}>{$_('community_roles.add_role')}</button>
		</div>
		{#if roles.length}
			<h3>{$_('community_roles.rooms_heading')}</h3>
			<p class="mods-note">{$_('community_roles.rooms_note')}</p>
			<div class="room-list">
				{#each rooms as room (room.id)}
					<label><span>{room.type === 'voice' || (room.type as string) === 'category' ? '' : '#'}{room.name}{#if room.type === 'voice'}<small>{$_('community_roles.voice_room')}</small>{:else if (room.type as string) === 'category'}<small>{$_('community_roles.folder')}</small>{/if}{#if room.description}<small>{room.description}</small>{/if}</span>
						<select class="w-field" aria-label={$_('community_roles.room_role_label', { values: { name: room.name } })} value={channelRoles[room.id] ?? ''} onchange={event => { channelRoles = { ...channelRoles, [room.id]: event.currentTarget.value }; saved = ''; dirty = true; }}>
							<option value="">{$_('community_roles.no_role_required')}</option>
							{#each roles as role (role.id)}<option value={role.id}>{role.name || $_('community_roles.unnamed')}</option>{/each}
						</select>
					</label>
				{/each}
			</div>
		{/if}
		<!-- Beside the button: the list above it can be longer than the screen. -->
		{#if error && saveFailed}<p class="error" role="alert">{error}</p>{/if}
		<div class="actions"><button class="w-btn w-btn--primary save" type="button" onclick={save} disabled={saving || roles.some(role => !role.name.trim())}>{saving ? $_('community_roles.saving') : $_('community_roles.save_roles')}</button><button type="button" class="w-btn" onclick={() => refresh()} disabled={saving}>{$_('community_roles.reload')}</button>{#if saved}<span class="saved" role="status">{saved}</span>{/if}</div>
	{/if}
</details>

<style>
	.community-roles { padding: 20px 0; border-top: var(--w-bw) solid var(--w-line); }
	summary { display: grid; gap: 2px; cursor: pointer; }
	summary strong { color: var(--w-text); font: var(--w-t-subhead); }
	summary span, p, small { color: var(--w-mute); font: var(--w-t-small); }
	h3 { margin: 24px 0 4px; color: var(--w-text); font: var(--w-t-subhead); }
	.role-list, .room-list { display: grid; margin: 12px 0; }
	.role-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr) auto; gap: 8px 12px; align-items: end; padding: 12px 0; border-top: var(--w-bw) solid var(--w-line); }
	label { display: grid; gap: 4px; color: var(--w-mute); font: var(--w-t-caption); }
	.add { justify-self: start; margin-top: 4px; }
	.room-list label { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 48px; padding: 6px 0; border-top: var(--w-bw) solid var(--w-line); color: var(--w-text); font: var(--w-t-label); }
	.room-list small { display: block; margin-top: 2px; }
	.room-list select { flex: none; width: 200px; }
	.saved { color: var(--w-text); font: var(--w-t-small); }
	.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
	.error { color: var(--w-danger); }
	.role-row--fixed { grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); align-items: center; }
	.role-row--fixed strong { color: var(--w-text); font: var(--w-t-label); }
	.role-row--fixed span { color: var(--w-mute); font: var(--w-t-small); }
	.self-pick { grid-column: 1 / 3; grid-row: 2; display: flex; align-items: center; gap: 8px; color: var(--w-text); font: var(--w-t-small); }
	.hide-role { grid-row: 3; }
	.self-pick input { flex: none; width: 16px; height: 16px; margin: 0; accent-color: var(--w-accent); }
	.mods-note { margin: 0 0 10px; }
	@media (max-width: 650px) {
		.role-row { grid-template-columns: minmax(0, 1fr); }
		.role-row > .w-btn { justify-self: start; }
		.self-pick, .hide-role { grid-column: auto; grid-row: auto; }
		.room-list label { flex-direction: column; align-items: stretch; gap: 6px; }
		.room-list select { width: 100%; }
	}
</style>
