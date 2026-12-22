<script lang="ts">
	import { _ } from '$lib/i18n';
	import { confirmAction } from '$lib/confirm';
	import { onMount, onDestroy, untrack } from 'svelte';
	import { currentUser } from '$lib/socket';
	import { getApiBase } from '$lib/api/utils';
	import { getAuthToken, authSessionGeneration } from '$lib/authSession';
	import { ALL_LORE_CAPABILITIES, BUILT_IN_LORE_ROLES, CAPABILITY_DESCRIPTIONS, CAPABILITY_LABELS,
		deleteLoreRole, fetchLoreRoles, setLoreDefaultPolicy, setLoreGuestFileChanges, upsertLoreRole,
		type LoreDefaultPolicy, type LoreRoleDef, type LoreRolesState } from '$lib/api/lore';
	import { sameRoleDraft } from '$lib/lore/workspacePresentation';
	import LoreIcon from './LoreIcon.svelte';
	import Switch from '../ui/Switch.svelte';

	let { onClose = () => {}, onDirtyChange }: { onClose?: () => void; onDirtyChange?: (dirty: boolean) => void } = $props();
	const server = getApiBase();
	const generation = authSessionGeneration(server);
	let alive = true;
	let isAdmin = $derived(['owner', 'admin'].includes(($currentUser?.highestRole ?? '').toLowerCase()));
	let loading = $state(true);
	let busy = $state(false);
	let roles = $state<LoreRoleDef[]>([]);
	let policy = $state<LoreDefaultPolicy>('view');
	let policyDraft = $state<LoreDefaultPolicy>('view');
	let guestFiles = $state(false);
	let guestFilesDraft = $state(false);
	let selected = $state('');
	let draft = $state({ name: '', description: '', capabilities: [] as string[] });
	let status = $state('');
	let error = $state('');
	let role = $derived(roles.find(item => item.id === selected));
	let locked = $derived(selected === 'owner' || selected === 'admin');
	let isNew = $derived(selected === '@new');
	let dirty = $derived(selected === '@policy' ? policyDraft !== policy || guestFilesDraft !== guestFiles : isNew ? !!draft.name || !!draft.description || !sameRoleDraft(draft, { name: '', description: '', capabilities: [] }) : !!role && !sameRoleDraft(draft, role));
	$effect(() => { const value = dirty || busy; untrack(() => onDirtyChange?.(value)); });
	onDestroy(() => { alive = false; onDirtyChange?.(false); });
	function active() { return alive && isAdmin && getApiBase() === server && authSessionGeneration(server) === generation; }
	function token() {
		if (!active()) throw new Error($_('lore_roles.err_session'));
		const value = getAuthToken(server); if (!value) throw new Error($_('lore_roles.err_sign_in')); return value;
	}
	function apply(state: LoreRolesState) { roles = state.roles; policy = state.defaultPolicy; guestFiles = state.guestFileChanges; }
	const mayDiscard = (title: string) => confirmAction({ title, confirm: $_('common.discard'), cancel: $_('common.cancel'), danger: true });
	async function choose(id: string, ask = true) {
		if (busy || (ask && dirty && !(await mayDiscard($_('lore_roles.confirm_discard_perm'))))) return;
		selected = id; policyDraft = policy; guestFilesDraft = guestFiles;
		const found = roles.find(item => item.id === id);
		draft = found ? { name: found.name, description: found.description, capabilities: [...found.capabilities] } : { name: '', description: '', capabilities: [] };
		error = ''; status = '';
	}
	async function load() {
		if (busy || (dirty && !(await mayDiscard($_('lore_roles.confirm_reload'))))) return;
		loading = true; error = '';
		try { const state = await fetchLoreRoles(token()); if (!active()) return; apply(state); choose(roles[0]?.id ?? '@new', false); }
		catch (e) { if (alive) error = e instanceof Error ? e.message : $_('lore_roles.err_load'); }
		finally { if (alive) loading = false; }
	}
	onMount(() => { if (isAdmin) void load(); else loading = false; });
	function toggle(capability: string) {
		if (busy || locked) return;
		draft.capabilities = draft.capabilities.includes(capability) ? draft.capabilities.filter(item => item !== capability) : [...draft.capabilities, capability];
	}
	/** Two settings, one Save. If the second fails, the first stands and the switch stays unsaved. */
	async function savePolicy(): Promise<LoreRolesState> {
		let state = await setLoreDefaultPolicy(token(), policyDraft);
		if (guestFilesDraft !== state.guestFileChanges) {
			if (active()) apply(state);
			state = await setLoreGuestFileChanges(token(), guestFilesDraft);
		}
		return state;
	}
	async function save() {
		if (busy || !dirty || locked) return;
		error = ''; status = '';
		if (selected !== '@policy' && !draft.name.trim()) { error = $_('lore_roles.err_name'); return; }
		busy = true;
		try {
			const existing = new Set(roles.map(item => item.id));
			const state = selected === '@policy' ? await savePolicy() : await upsertLoreRole(token(), {
				...(isNew ? {} : { id: selected }), name: draft.name.trim(), description: draft.description.trim(), capabilities: [...draft.capabilities]
			});
			if (!active()) return;
			apply(state);
			if (isNew) selected = state.roles.find(item => !existing.has(item.id))?.id ?? '@new';
			const updated = roles.find(item => item.id === selected);
			if (updated) draft = { name: updated.name, description: updated.description, capabilities: [...updated.capabilities] };
			policyDraft = policy; guestFilesDraft = guestFiles; status = $_('lore_roles.saved');
		} catch (e) { if (alive) error = e instanceof Error ? e.message : $_('lore_roles.err_save'); }
		finally { if (alive) busy = false; }
	}
	async function remove() {
		if (busy || !role || BUILT_IN_LORE_ROLES.includes(role.id)) return;
		const doomed = role;
		if (!(await confirmAction({ title: $_('lore_roles.confirm_delete', { values: { name: doomed.name } }), confirm: $_('lore_roles.delete_role'), cancel: $_('common.cancel'), danger: true })) || busy) return;
		busy = true; error = '';
		try {
			const state = await deleteLoreRole(token(), doomed.id); if (!active()) return;
			apply(state); busy = false; choose(roles[0]?.id ?? '@new', false); status = $_('lore_roles.role_deleted');
		} catch (e) { if (alive) error = e instanceof Error ? e.message : $_('lore_roles.err_delete'); }
		finally { if (alive) busy = false; }
	}
	async function close() { if (!busy && (!dirty || await mayDiscard($_('lore_roles.confirm_discard_perm')))) onClose(); }
</script>

<section class="roles-admin" aria-label={$_('lore_roles.editor_label')} aria-busy={busy || loading}>
	<header class="roles-head"><div><h2>{$_('lore_roles.title')}</h2><p>{$_('lore_roles.title_help')}</p></div><button onclick={close} disabled={busy} aria-label={$_('lore_roles.close_aria')}><LoreIcon name="close" /></button></header>
	{#if !isAdmin}<p role="alert">{$_('lore_roles.only_admin')}</p>
	{:else if loading}<p role="status">{$_('lore_roles.loading')}</p>
	{:else}
		{#if error}<p class="roles-error" role="alert">{error} <button disabled={busy} onclick={() => void load()}>{$_('lore_roles.reload')}</button></p>{/if}
		{#if status}<p class="roles-status" role="status">{status}</p>{/if}
		<div class="roles-layout">
			<nav class="roles-list" aria-label={$_('lore_roles.choose_aria')}>
				<p class="roles-eyebrow">{$_('lore_roles.roles_eyebrow')}</p>
				{#each roles as item (item.id)}<button class:chosen={selected === item.id} aria-current={selected === item.id ? 'true' : undefined} disabled={busy} onclick={() => choose(item.id)}><span>{item.name}</span><small>{['owner', 'admin'].includes(item.id) ? $_('lore_roles.system_role') : $_('lore_roles.n_permissions', { values: { count: item.capabilities.length } })}</small></button>{/each}
				<button class:chosen={isNew} disabled={busy} onclick={() => choose('@new')}>+ {$_('lore_roles.new_role')}</button>
				<hr /><button class:chosen={selected === '@policy'} disabled={busy} onclick={() => choose('@policy')}>{$_('lore_roles.default_access')}<small>{$_('lore_roles.default_access_sub')}</small></button>
			</nav>
			<div class="role-editor">
				<div class="role-fields">
					{#if selected === '@policy'}
						<h3>{$_('lore_roles.policy_title')}</h3><p>{$_('lore_roles.policy_help')}</p>
						<label class="permission-row"><input type="radio" name="lore-policy" value="view" bind:group={policyDraft} disabled={busy} /><span><strong>{$_('lore_roles.view_only')}</strong><small>{$_('lore_roles.view_only_desc')}</small></span></label>
						<label class="permission-row"><input type="radio" name="lore-policy" value="open" bind:group={policyDraft} disabled={busy} /><span><strong>{$_('lore_roles.open_access')}</strong><small>{$_('lore_roles.open_access_desc')}</small></span></label>
						<div class="guest-files"><span><strong id="lore-guest-files">{$_('lore_roles.guest_files')}</strong><small id="lore-guest-files-hint">{$_('lore_roles.guest_files_hint')}</small></span><Switch labelledby="lore-guest-files" describedby="lore-guest-files-hint" bind:checked={guestFilesDraft} disabled={busy} /></div>
					{:else if locked}
						<div class="system-role"><LoreIcon name="shield" size={30} /><h3>{role?.name}</h3><p>{$_('lore_roles.system_role_desc')}</p><p>{$_('lore_roles.system_role_enforced')}</p></div>
					{:else}
						<label class="role-field">{$_('lore_roles.role_name')}<input bind:value={draft.name} maxlength="48" disabled={busy} placeholder={$_('lore_roles.role_name_placeholder')} /></label>
						<label class="role-field">{$_('lore_roles.description')}<textarea bind:value={draft.description} maxlength="280" rows="2" disabled={busy} placeholder={$_('lore_roles.description_placeholder')}></textarea></label>
						<h3>{$_('lore_roles.permissions')}</h3>
						{#each ALL_LORE_CAPABILITIES as capability}<label class="permission-row"><input type="checkbox" checked={draft.capabilities.includes(capability)} disabled={busy} onchange={() => toggle(capability)} /><span><strong>{CAPABILITY_LABELS[capability] ?? capability}</strong><small>{CAPABILITY_DESCRIPTIONS[capability] ?? capability}</small></span></label>{/each}
					{/if}
				</div>
				<footer class="role-footer"><span>{dirty ? $_('common.unsaved_changes') : $_('lore_roles.no_unsaved')}</span><div>
					{#if role && !BUILT_IN_LORE_ROLES.includes(role.id)}<button class="role-delete" disabled={busy} onclick={() => void remove()}>{$_('lore_roles.delete_role')}</button>{/if}
					<button disabled={busy || !dirty} onclick={() => choose(selected)}>{$_('common.cancel')}</button><button class="role-save" disabled={busy || !dirty || locked} onclick={() => void save()}>{busy ? $_('lore_roles.saving') : isNew ? $_('lore_roles.create_role') : $_('lore_roles.save_changes')}</button>
				</div></footer>
			</div>
		</div>
	{/if}
</section>

<style>
	.roles-admin { display:flex; flex-direction:column; min-height:0; width:100%; max-height:80vh; color:var(--text-primary, #e8eded); background:var(--bg-primary, #111b20); font-size:14px; }
	.roles-head { display:flex; justify-content:space-between; align-items:flex-start; gap:20px; padding:22px; border-bottom:1px solid var(--border-color, #334047); }
	h2 { margin:0; font-size:20px; } h3 { margin:20px 0 12px; font-size:16px; } p { line-height:1.6; margin:6px 0; }
	.roles-head p,small,.role-footer>span { color:var(--text-secondary, #b7c3c9); } small { display:block; margin-top:4px; font-size:13px; line-height:1.5; }
	button,input,textarea { font:inherit; color:inherit; } button { min-height:36px; border:1px solid var(--border-color, #334047); border-radius:7px; padding:8px 12px; background:var(--bg-secondary, #1b292f); cursor:pointer; } button:disabled { opacity:.5; cursor:not-allowed; }
	button:focus-visible,input:focus-visible,textarea:focus-visible { outline:2px solid var(--accent-color, #7cbeb2); outline-offset:3px; }
	.roles-layout { display:grid; grid-template-columns:210px minmax(0,1fr); flex:1; min-height:0; }
	.roles-list { overflow:auto; padding:16px 12px; border-right:1px solid var(--border-color, #334047); }.roles-list button { display:block; width:100%; text-align:left; margin:5px 0; border-color:transparent; background:transparent; }.roles-list button.chosen { border-color:var(--accent-color, #7cbeb2); background:var(--bg-secondary, #1b292f); }
	.roles-eyebrow { font-size:11px; letter-spacing:.1em; text-transform:uppercase; padding:0 12px; }.roles-list hr { border:0; border-top:1px solid var(--border-color, #334047); margin:18px 0; }
	.role-editor { display:flex; flex-direction:column; min-height:0; }.role-fields { padding:24px; overflow:auto; flex:1; }.role-field { display:block; margin-bottom:18px; font-size:13px; }
	.role-field input,.role-field textarea { display:block; width:100%; box-sizing:border-box; margin-top:7px; padding:10px 12px; border:1px solid var(--border-color, #334047); border-radius:7px; background:var(--bg-secondary, #1b292f); }.role-field textarea { resize:vertical; }
	.permission-row { display:flex; align-items:flex-start; gap:14px; padding:15px 0; border-bottom:1px solid var(--border-color, #334047); cursor:pointer; }.permission-row input { width:18px; height:18px; margin:3px 0; flex-shrink:0; accent-color:var(--accent-color, #7cbeb2); }
	.guest-files { display:flex; align-items:flex-start; justify-content:space-between; gap:14px; padding:15px 0; }
	.role-footer { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; padding:16px 22px; border-top:1px solid var(--border-color, #334047); background:var(--bg-secondary, #1b292f); }.role-footer div { display:flex; flex-wrap:wrap; gap:8px; }.role-footer>span { font-size:12px; }.role-save { border-color:var(--accent-color, #7cbeb2); font-weight:650; }.role-delete { color:var(--danger-color, #e68b87); }
	.roles-error,.roles-status { padding:12px 22px; }.roles-error { border-left:3px solid var(--danger-color, #e68b87); }.system-role { padding:20px 0; max-width:55ch; }.system-role :global(svg) { color:var(--accent-color, #7cbeb2); }
	@media(max-width:650px) { .roles-layout { grid-template-columns:1fr; }.roles-list { display:flex; flex-wrap:wrap; max-height:190px; border-right:0; border-bottom:1px solid var(--border-color, #334047); }.roles-list button { width:auto; flex:1 0 130px; }.roles-eyebrow,.roles-list hr { display:none; }.role-fields { padding:18px; }.roles-admin { max-height:none; } }
</style>
