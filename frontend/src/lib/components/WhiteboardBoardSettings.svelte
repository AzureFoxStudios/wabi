<script lang="ts">
	import { _ } from '$lib/i18n';
	import { roleDefinitions } from '$lib/presenceStore';
	import BaseModal from './BaseModal.svelte';
	import Segmented from './ui/Segmented.svelte';
	import Select from './ui/Select.svelte';
	import { portal } from '$lib/actions/portal';
	import { get } from 'svelte/store';
	import { boardStore, policy } from '$lib/whiteboard/boardStore';
	import type { WhiteboardPolicy } from '$lib/whiteboard/boardTypes';

	export let open = false;
	export let onClose: () => void = () => {};

	let draftDrawRole: NonNullable<WhiteboardPolicy['drawRole']> = 'participants';
	$: drawRoleOptions = ['participants', 'moderators', 'admins', 'owner', 'custom'].map((value) => ({ value, label: $_(`wb.draw_${value}`) }));
	let draftRoles: string[] = [];
	let roleSearch = '';
	const assignableBoardRoles = new Set(['owner', 'admin', 'developer', 'mod', 'artist', 'member']);
	$: availableRoles = $roleDefinitions.filter(role => assignableBoardRoles.has(role.roleName.toLowerCase()));
	$: filteredRoles = availableRoles.filter(role => `${role.displayName} ${role.roleName}`.toLowerCase().includes(roleSearch.toLowerCase()));
	let draftAccess: WhiteboardPolicy['access'] = 'open';
	let draftWriteAccess: WhiteboardPolicy['writeAccess'] = 'anyone';

	$: if (open) {
		const current = get(policy);
		draftRoles = [...(current?.drawRoles || [])];
		roleSearch = '';
		draftDrawRole = current?.drawRole || 'participants';
		draftAccess = current?.access || 'open';
		draftWriteAccess = current?.writeAccess || 'anyone';
	}

	function handleSave(): void {
		boardStore.setWhiteboardPolicy({ access: draftAccess, writeAccess: draftWriteAccess, drawRole: draftDrawRole, drawRoles: draftDrawRole === 'custom' ? draftRoles : [] });
		onClose();
	}

	function handleKeydown(event: KeyboardEvent): void {
		if (open && event.key === 'Escape') {
			event.preventDefault();
			onClose();
		}
	}
</script>

<svelte:window on:keydown={handleKeydown} />

{#if open}
 <div use:portal={(document.fullscreenElement as HTMLElement) || document.body}>
 <BaseModal isOpen={open} title={$_('wb.board_settings')} {onClose} width="440px" overlayZIndex={1700}>
 <div class="board-settings-body">
		<div class="wb-settings-section">
			<span class="wb-settings-label">{$_('wb.pref_viewing')}</span>
			<Segmented label={$_('wb.board_access')} bind:value={draftAccess} options={[{ value: 'open', label: $_('wb.web_and_desktop') }, { value: 'desktop_only', label: $_('wb.desktop_app_only') }]} />
			<span class="wb-settings-description">
				{draftAccess === 'open'
					? 'View and edit from web or desktop.'
					: 'Web clients show a desktop-app requirement. This is a client preference.'}
			</span>
		</div>

		<div class="wb-settings-section">
			<span class="wb-settings-label">{$_('wb.pref_drawing')}</span>
			<Segmented label={$_('wb.devices_can_draw')} bind:value={draftWriteAccess} options={[{ value: 'anyone', label: $_('wb.web_and_desktop') }, { value: 'desktop', label: $_('wb.desktop_app_only') }]} />
			<span class="wb-settings-description">
				{draftWriteAccess === 'anyone'
					? 'Web and desktop users can draw.'
					: 'Web clients become view-only. Drawing permissions still apply to desktop users.'}
			</span>
		</div>

		<div class="wb-settings-section"><label class="wb-settings-label" for="board-draw-role">{$_('wb.who_can_draw')} <span tabindex="0" class="policy-help" aria-label={$_('wb.draw_permissions_help')} title={$_('wb.draw_permissions_tip')}>ⓘ</span></label><Select id="board-draw-role" ariaLabel={$_('wb.who_can_draw')} options={drawRoleOptions} value={draftDrawRole} onchange={(value) => (draftDrawRole = value as typeof draftDrawRole)} /><p class="wb-settings-description">Everyone with channel access can view. Drawing uses each person's current server role.</p></div>
        {#if draftDrawRole === 'custom'}
         <div class="custom-roles">
          <input class="w-field" type="search" aria-label={$_('wb.search_roles')} placeholder={$_('wb.search_server_roles')} bind:value={roleSearch} />
          <div class="role-inventory">
           {#each filteredRoles as role (role.roleName)}<label><input class="w-check" type="checkbox" checked={draftRoles.includes(role.roleName)} on:change={(event) => { draftRoles = event.currentTarget.checked ? [...new Set([...draftRoles,role.roleName])] : draftRoles.filter(name => name !== role.roleName); }} />{role.displayName}</label>{/each}
           {#if !filteredRoles.length}<p>{$_('wb.no_matching_roles')}</p>{/if}
          </div>
          {#each draftRoles.filter(name => !availableRoles.some(role => role.roleName.toLowerCase() === name.toLowerCase())) as name}<label><input class="w-check" type="checkbox" checked on:change={() => draftRoles = draftRoles.filter(role => role !== name)} />{name} · unavailable role</label>{/each}
          <p>{draftRoles.length} selected · roles follow each member’s current server assignment. The owner can always manage this board.</p>
          {#if !$roleDefinitions.length}<p class="role-help">{$_('wb.no_roles_received')}</p>{/if}
         </div>
        {/if}
		<div class="wb-settings-actions">
			<button type="button" class="w-btn" on:click={onClose}>{$_('common.cancel')}</button>
			<button type="button" class="w-btn w-btn--primary" disabled={draftDrawRole === 'custom' && draftRoles.length === 0} on:click={handleSave}>{$_('common.save')}</button>
		</div>
	</div></BaseModal></div>
{/if}

<style>
	.wb-settings-section {
		display: grid;
		gap: 8px;
		padding-block: 14px;
	}
	.wb-settings-section:first-child {
		padding-top: 0;
	}
	.wb-settings-section + .wb-settings-section {
		border-top: var(--w-bw) solid var(--w-line);
	}
	.wb-settings-label {
		font: var(--w-t-label);
	}
	.wb-settings-description,
	.wb-settings-note,
	.custom-roles p {
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.policy-help {
		color: var(--w-mute);
		cursor: help;
	}
	.custom-roles {
		display: grid;
		gap: 10px;
		padding-bottom: 14px;
	}
	.role-inventory {
		display: grid;
		gap: 6px;
		max-height: 168px;
		overflow: auto;
	}
	.custom-roles label {
		display: flex;
		align-items: center;
		gap: 10px;
		min-height: 28px;
	}
	.wb-settings-actions {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
		padding-top: 6px;
	}
</style>
