<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount, onDestroy, untrack } from 'svelte';
	import { currentUser } from '$lib/socket';
	import { getApiBase } from '$lib/api/utils';
	import { getAuthToken, authSessionGeneration } from '$lib/authSession';
	import { ALL_LORE_CAPABILITIES, BUILT_IN_LORE_ROLES, CAPABILITY_DESCRIPTIONS, CAPABILITY_LABELS,
		deleteLoreRole, fetchLoreRoles, setLoreDefaultPolicy, setLoreGuestFileChanges, upsertLoreRole,
		type LoreDefaultPolicy, type LoreRoleDef, type LoreRolesState } from '$lib/api/lore';
	import { sameRoleDraft } from '$lib/lore/workspacePresentation';
	import { confirmAction } from '$lib/confirm';
	import Icon from '../ui/Icon.svelte';
	import Notice from '../ui/Notice.svelte';
	import Switch from '../ui/Switch.svelte';

	let { onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void } = $props();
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
</script>

<section class="roles-admin" aria-label={$_('lore_roles.editor_label')} aria-busy={busy || loading}>
	<p class="roles-lead">{$_('lore_roles.title_help')}</p>
	{#if !isAdmin}<p role="alert">{$_('lore_roles.only_admin')}</p>
	{:else if loading}<p role="status">{$_('lore_roles.loading')}</p>
	{:else}
		{#if error}<Notice title={error} onretry={() => void load()} retryLabel={$_('lore_roles.reload')} />{/if}
		{#if status}<Notice tone="info" title={status} />{/if}
		<div class="roles-layout">
			<nav class="roles-list" aria-label={$_('lore_roles.choose_aria')}>
				<p class="w-kicker">{$_('lore_roles.roles_eyebrow')}</p>
				{#each roles as item (item.id)}<button class:chosen={selected === item.id} aria-current={selected === item.id ? 'true' : undefined} disabled={busy} onclick={() => choose(item.id)}><span>{item.name}</span><small>{['owner', 'admin'].includes(item.id) ? $_('lore_roles.system_role') : item.capabilities.length === 1 ? $_('lore_roles.one_permission') : $_('lore_roles.n_permissions', { values: { count: item.capabilities.length } })}</small></button>{/each}
				<button class:chosen={isNew} disabled={busy} onclick={() => choose('@new')}><span><Icon name="plus" size={16} />{$_('lore_roles.new_role')}</span></button>
				<button class:chosen={selected === '@policy'} disabled={busy} onclick={() => choose('@policy')}>{$_('lore_roles.default_access')}<small>{$_('lore_roles.default_access_sub')}</small></button>
			</nav>
			<div class="role-editor">
				<div class="role-fields">
					{#if selected === '@policy'}
						<h3>{$_('lore_roles.policy_title')}</h3><p>{$_('lore_roles.policy_help')}</p>
						<label class="w-choice permission-row"><input class="w-radio" type="radio" name="lore-policy" value="view" bind:group={policyDraft} disabled={busy} /><span><strong>{$_('lore_roles.view_only')}</strong><small>{$_('lore_roles.view_only_desc')}</small></span></label>
						<label class="w-choice permission-row"><input class="w-radio" type="radio" name="lore-policy" value="open" bind:group={policyDraft} disabled={busy} /><span><strong>{$_('lore_roles.open_access')}</strong><small>{$_('lore_roles.open_access_desc')}</small></span></label>
						<div class="guest-files"><span><strong id="lore-guest-files">{$_('lore_roles.guest_files')}</strong><small id="lore-guest-files-hint">{$_('lore_roles.guest_files_hint')}</small></span><Switch labelledby="lore-guest-files" describedby="lore-guest-files-hint" bind:checked={guestFilesDraft} disabled={busy} /></div>
					{:else if locked}
						<div class="system-role"><h3>{role?.name}</h3><p>{$_('lore_roles.system_role_desc')}</p><p>{$_('lore_roles.system_role_enforced')}</p></div>
					{:else}
						<label class="role-field">{$_('lore_roles.role_name')}<input class="w-field" bind:value={draft.name} maxlength="48" disabled={busy} placeholder={$_('lore_roles.role_name_placeholder')} /></label>
						<label class="role-field">{$_('lore_roles.description')}<textarea class="w-field" bind:value={draft.description} maxlength="280" rows="2" disabled={busy} placeholder={$_('lore_roles.description_placeholder')}></textarea></label>
						<h3>{$_('lore_roles.permissions')}</h3>
						{#each ALL_LORE_CAPABILITIES as capability}<label class="w-choice permission-row"><input class="w-check" type="checkbox" checked={draft.capabilities.includes(capability)} disabled={busy} onchange={() => toggle(capability)} /><span><strong>{CAPABILITY_LABELS[capability] ?? capability}</strong><small>{CAPABILITY_DESCRIPTIONS[capability] ?? capability}</small></span></label>{/each}
					{/if}
				</div>
				<footer class="role-footer"><span>{dirty ? $_('common.unsaved_changes') : $_('lore_roles.no_unsaved')}</span><div>
					{#if role && !BUILT_IN_LORE_ROLES.includes(role.id)}<button class="w-btn w-btn--sm w-btn--danger" disabled={busy} onclick={() => void remove()}>{$_('lore_roles.delete_role')}</button>{/if}
					<button class="w-btn w-btn--sm w-btn--quiet" disabled={busy || !dirty} onclick={() => choose(selected)}>{$_('common.cancel')}</button><button class="w-btn w-btn--sm w-btn--primary" disabled={busy || !dirty || locked} onclick={() => void save()}>{busy ? $_('lore_roles.saving') : isNew ? $_('lore_roles.create_role') : $_('lore_roles.save_changes')}</button>
				</div></footer>
			</div>
		</div>
	{/if}
</section>

<style>
	.roles-admin { display: grid; gap: 16px; min-width: 0; }
	p:not(.w-kicker) { margin: 0; color: var(--w-mute); font: var(--w-t-small); text-wrap: pretty; }
	.roles-lead { max-width: 64ch; }
	h3 { margin: 0 0 6px; font: var(--w-t-subhead); }
	small { display: block; color: var(--w-mute); font: var(--w-t-small); }
	.roles-layout { display: grid; grid-template-columns: 200px minmax(0, 1fr); border-top: var(--w-bw) solid var(--w-line); }
	.roles-list { display: flex; flex-direction: column; gap: 1px; padding: 16px 12px 16px 0; border-inline-end: var(--w-bw) solid var(--w-line); }
	.roles-list .w-kicker { margin: 0 10px 6px; }
	.roles-list button { width: 100%; margin: 0; padding: 7px 10px; border: 0; border-radius: var(--radius-md); background: none; color: var(--w-text); font: var(--w-t-label); text-align: start; cursor: pointer; }
	.roles-list button > span { display: flex; align-items: center; gap: 8px; }
	.roles-list button:is(:hover, .chosen) { background: var(--w-raise); }
	.roles-list button:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.roles-list button:last-child { margin-top: 12px; }
	.roles-list button small { color: var(--w-faint); font: var(--w-t-caption); }
	.role-editor { min-width: 0; padding-inline-start: 28px; }
	.role-fields { padding: 20px 0; }
	.role-field { display: grid; gap: 6px; margin-bottom: 16px; font: var(--w-t-label); }
	.role-field textarea { resize: vertical; }
	.permission-row { padding: 11px 0; border-top: var(--w-bw) solid var(--w-line); }
	.guest-files { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 11px 0; border-top: var(--w-bw) solid var(--w-line); }
	:is(.permission-row, .guest-files) strong { font: var(--w-t-label); }
	.system-role { display: grid; gap: 6px; max-width: 60ch; }
	.role-footer { position: sticky; bottom: 0; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; padding: 12px 0; border-top: var(--w-bw) solid var(--w-line); background: var(--w-bg); }
	.role-footer > span { color: var(--w-faint); font: var(--w-t-small); }
	.role-footer div { display: flex; flex-wrap: wrap; gap: 8px; }
	@container (max-width: 700px) {
		.roles-layout { grid-template-columns: minmax(0, 1fr); }
		.roles-list { flex-flow: row wrap; padding-inline: 0; border-inline-end: 0; border-bottom: var(--w-bw) solid var(--w-line); }
		.roles-list .w-kicker { width: 100%; margin-inline: 0; }
		.roles-list button { width: auto; }
		.roles-list button:last-child { margin-top: 0; }
		.role-editor { padding-inline-start: 0; }
	}
</style>
