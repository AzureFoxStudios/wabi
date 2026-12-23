<script lang="ts">
	import { _ } from '$lib/i18n';
    import Icon from '$lib/components/ui/Icon.svelte';
    import { onMount, untrack } from 'svelte';
    import { activeServerUrl } from '$lib/serverUrl';
    import { currentUser, connected } from '$lib/socket';
    import { getAuthToken, authSessionGeneration, onAuthSessionCleared } from '$lib/authSession';
    import { serviceRoleServicesLocked } from '$lib/adminRankAffordances';
    import { serviceAccessRequest, type ServiceRole, type ServiceAccessSnapshot } from '$lib/api/serviceAccess';
    let snapshot = $state<ServiceAccessSnapshot | null>(null);
    let busy = $state(false), error = $state(''), notice = $state(''), newName = $state('');
    let renameId = $state(''), renameName = $state(''), deleteId = $state('');
    let sessionVersion = $state(0);
    let epoch = 0;
    const canEdit = $derived($connected && ['owner', 'admin'].includes($currentUser?.highestRole || ''));
    onMount(() => onAuthSessionCleared(() => { epoch++; sessionVersion++; snapshot = null; }));
    $effect(() => {
        const server = $activeServerUrl, actor = $currentUser?.dbUserId, enabled = canEdit, version = sessionVersion;
        untrack(() => { epoch++; snapshot = null; error = ''; notice = ''; newName = ''; renameId = ''; deleteId = ''; busy = false; if (enabled && actor) void request(); });
        return () => { epoch++; };
    });
    async function request(roles?: ServiceRole[], message = '') {
        const server = $activeServerUrl, actor = $currentUser?.dbUserId;
        const generation = authSessionGeneration(server), token = getAuthToken(server), ticket = ++epoch;
        if (!canEdit || !token || (roles && !snapshot)) return;
        const current = () => ticket === epoch && server === $activeServerUrl && actor === $currentUser?.dbUserId && generation === authSessionGeneration(server) && canEdit;
        busy = true; error = ''; notice = '';
        try {
            const result = await serviceAccessRequest(server, token, roles ? { revision: snapshot!.access.revision, roles } : undefined);
            if (!current()) return;
            snapshot = result; notice = message; renameId = ''; deleteId = '';
            if (message === $_('srp.role_created')) newName = '';
        } catch (e) { if (current()) error = e instanceof Error ? e.message : String(e); }
        finally { if (current()) busy = false; }
    }
    function change(id: string, patch: Partial<ServiceRole>) {
        if (!snapshot || busy) return;
        void request(snapshot.access.roles.map(r => r.id === id ? { ...r, ...patch } : r), $_('srp.role_saved'));
    }
    function toggle(role: ServiceRole, field: 'services' | 'members', value: string | number, checked: boolean) {
        if (field === 'services') change(role.id, { services: checked ? [...role.services, value as string] : role.services.filter(v => v !== value) });
        else change(role.id, { members: checked ? [...role.members, value as number] : role.members.filter(v => v !== value) });
    }
    function pick(role: ServiceRole, field: 'services' | 'members', value: string | number, input: HTMLInputElement) {
        const checked = input.checked;
        input.checked = field === 'services' ? role.services.includes(value as string) : role.members.includes(value as number);
        toggle(role, field, value, checked);
    }
    function closeable(node: HTMLDetailsElement) {
        const outside = (event: PointerEvent) => { if (!node.contains(event.target as Node)) node.open = false; };
        const escape = (event: KeyboardEvent) => { if (event.key === 'Escape' && node.open) { node.open = false; node.querySelector('summary')?.focus(); } };
        document.addEventListener('pointerdown', outside); node.addEventListener('keydown', escape);
        return { destroy() { document.removeEventListener('pointerdown', outside); node.removeEventListener('keydown', escape); } };
    }
    function create() {
        if (!snapshot || busy || !newName.trim()) return;
        void request([...snapshot.access.roles, { id: crypto.randomUUID(), name: newName.trim(), services: [], members: [] }], $_('srp.role_created'));
    }
    function remove(id: string) {
        if (!snapshot || busy) return;
        void request(snapshot.access.roles.filter(r => r.id !== id), $_('srp.role_deleted'));
    }
</script>

<section class="admin-section service-roles" aria-label={$_('srp.aria')} aria-busy={busy}>
    <h4>{$_('srp.heading')}</h4>
    <p>{$_('srp.desc')}</p>
    {#if error}<div role="alert" class="feedback"><span>{error}</span><button type="button" class="w-btn" disabled={busy || !canEdit} onclick={() => request()}>{$_('lore_roles.reload')}</button></div>{/if}
    {#if notice}<p role="status">{notice}</p>{/if}
    {#if !canEdit}<p role="status">{$_('srp.connect_admin')}</p>
    {:else if !snapshot && !error}<p role="status">{$_('srp.loading')}</p>
    {:else if snapshot}
        {#if snapshot.services.length === 0}<p class="hint">{$_('srp.no_services')}</p>{/if}
        <ul class="roles">
            {#each snapshot.access.roles as role (role.id)}
                {@const builtin = role.id.startsWith('builtin:')}
                {@const servicesLocked = serviceRoleServicesLocked(role.id, $currentUser?.highestRole)}
                <li>
                    <div class="row">
                        {#if renameId === role.id}
                            <form class="rename" onsubmit={(e) => { e.preventDefault(); change(role.id, { name: renameName.trim() }); }}>
                                <input class="w-field" aria-label={$_('lore_roles.role_name')} maxlength="40" bind:value={renameName} disabled={busy} />
                                <button class="w-btn" disabled={busy || !renameName.trim()}>{$_('srp.save_name')}</button>
                                <button class="w-btn" type="button" disabled={busy} onclick={() => renameId = ''}>{$_('common.cancel')}</button>
                            </form>
                        {:else}<div class="name"><strong>{role.name}</strong><small>{builtin ? $_('srp.builtin') : $_('srp.custom')}</small></div>{/if}
                        <details class="picker" use:closeable>
                            <summary class="w-select" aria-label={$_('srp.services_for', { values: { name: role.name } })}>{$_('srp.services')}<span class="w-count">{role.services.length}</span><Icon name="chevDown" size={14} /></summary>
                            <div class="choices">
                                {#each snapshot.services as service (service.id)}
                                    <label class="w-choice"><input class="w-check" type="checkbox" checked={role.services.includes(service.id)} disabled={busy || servicesLocked} onchange={(e) => pick(role, 'services', service.id, e.currentTarget)} /><span>{service.name}<small>{service.exposed ? service.kind : $_('srp.not_exposed')}</small></span></label>
                                {/each}
                                {#each role.services.filter(id => !snapshot!.services.some(s => s.id === id)) as id}
                                    <label class="w-choice"><input class="w-check" type="checkbox" checked disabled={busy || servicesLocked} onchange={(e) => pick(role, 'services', id, e.currentTarget)} /><span>{id}<small>{$_('srp.no_longer')}</small></span></label>
                                {/each}
                                {#if !snapshot.services.length && !role.services.length}<p>{$_('srp.no_registered')}</p>{/if}
                            </div>
                        </details>
                        {#if !builtin}
                            <details class="picker" use:closeable>
                                <summary class="w-select" aria-label={$_('srp.members_for', { values: { name: role.name } })}>{$_('group_settings.members')}<span class="w-count">{role.members.length}</span><Icon name="chevDown" size={14} /></summary>
                                <div class="choices">
                                    {#each snapshot.members as member (member.id)}
                                        <label class="w-choice"><input class="w-check" type="checkbox" checked={role.members.includes(member.id)} disabled={busy} onchange={(e) => pick(role, 'members', member.id, e.currentTarget)} /><span>{member.name}</span></label>
                                    {/each}
                                    {#each role.members.filter(id => !snapshot!.members.some(m => m.id === id)) as id}
                                        <label class="w-choice"><input class="w-check" type="checkbox" checked disabled={busy} onchange={(e) => pick(role, 'members', id, e.currentTarget)} /><span>{$_('srp.unavail_member', { values: { id } })}</span></label>
                                    {/each}
                                </div>
                            </details>
                            <button type="button" class="w-btn" disabled={busy} onclick={() => { renameId = role.id; renameName = role.name; }}>{$_('forum_channel.rename_btn')}</button>
                            <button type="button" class="w-btn" disabled={busy} onclick={() => deleteId = role.id}>{$_('admin.actions.delete')}</button>
                        {/if}
                    </div>
                    {#if deleteId === role.id}
                        <div class="feedback" role="alert"><span>{$_('srp.delete_confirm', { values: { name: role.name, count: role.members.length } })}</span><button type="button" class="w-btn w-btn--danger" disabled={busy} onclick={() => remove(role.id)}>{$_('srp.delete_role')}</button><button type="button" class="w-btn" disabled={busy} onclick={() => deleteId = ''}>{$_('common.cancel')}</button></div>
                    {/if}
                </li>
            {/each}
        </ul>
        <form class="create" onsubmit={(e) => { e.preventDefault(); create(); }}>
            <input class="w-field" aria-label={$_('srp.new_role_aria')} placeholder={$_('srp.new_role_aria')} maxlength="40" bind:value={newName} disabled={busy} />
            <button class="w-btn" disabled={busy || !newName.trim()}>{$_('lore_roles.create_role')}</button>
        </form>
        <p class="hint">{$_('srp.grants_hint')}</p>
    {/if}
</section>

<style>
	.service-roles {
		min-width: 0;
	}
	p {
		color: var(--w-mute);
		font: var(--w-t-small);
		text-wrap: pretty;
	}
	.roles {
		margin: 12px 0;
		padding: 0;
		border-top: var(--w-bw) solid var(--w-line);
		list-style: none;
	}
	li {
		padding: 8px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.row,
	.create,
	.rename,
	.feedback {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.row {
		position: relative;
		min-height: 40px;
	}
	.name {
		flex: 1 1 160px;
		min-width: 0;
		font: var(--w-t-label);
		overflow-wrap: anywhere;
	}
	.rename {
		flex: 1 1 100%;
	}
	.rename .w-field,
	.create .w-field {
		flex: 1 1 180px;
		max-width: 320px;
	}
	small {
		display: block;
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.picker {
		position: relative;
	}
	summary {
		list-style: none;
	}
	summary::-webkit-details-marker {
		display: none;
	}
	.choices {
		position: absolute;
		inset-inline-end: 0;
		top: calc(100% + 4px);
		z-index: var(--z-dropdown);
		display: grid;
		box-sizing: border-box;
		width: min(320px, 75vw);
		max-height: 288px;
		overflow: auto;
		padding: 6px 12px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg2);
		box-shadow: var(--w-shadow);
	}
	.feedback {
		margin: 8px 0;
	}
	.feedback span {
		flex: 1 1 240px;
		font: var(--w-t-small);
	}
	.create + p {
		margin-top: 12px;
	}
	@media (max-width: 600px) {
		.name {
			flex-basis: 100%;
		}
		.picker {
			position: static;
		}
		.choices {
			inset-inline: 0 auto;
			width: min(320px, 100%);
		}
	}
</style>
