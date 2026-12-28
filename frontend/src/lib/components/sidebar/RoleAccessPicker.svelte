<!--
	Who can open a room: pick roles from a list. Nothing picked is everybody.
	The rules of what goes together are in channelSettingsModel; PickList is the look.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { listedRoles, refreshRoleHolders } from '$lib/serverRoles';
	import PickList from '../ui/PickList.svelte';
	import { accessChoices, dropAccess, pickAccess, pickedAccess, type RoomAccess } from './channelSettingsModel';

	interface Props {
		access: RoomAccess;
		label: string;
		/** Off for a server that cannot keep roles with a room: then only the ranks are offered. */
		withRoles?: boolean;
		/** A new room in a folder: nothing picked is the folder's people, and everybody is a pick of its own. */
		inFolder?: boolean;
		onchange: (access: RoomAccess) => void;
	}
	let { access, label, withRoles = true, inFolder = false, onchange }: Props = $props();

	const roles = $derived(withRoles ? $listedRoles : []);

	onMount(() => void refreshRoleHolders());
</script>

<div class="role-access">
	<PickList
		{label}
		picked={pickedAccess(access, $listedRoles, $_)}
		find={(query) => accessChoices(access, roles, query, $_, inFolder)}
		placeholder={$_('role_pick.find')}
		emptyText={$_(inFolder ? 'chset_model.gate_folder' : 'chset_model.gate_all')}
		noneText={(query) => $_('role_pick.none', { values: { query } })}
		alreadyText={$_('role_pick.already')}
		listNote={withRoles && !roles.length ? $_('role_pick.no_roles') : ''}
		onpick={(id) => onchange(pickAccess(access, id))}
		ondrop={(id) => onchange(dropAccess(access, id))}
	/>
	{#if access.roleIds.length}<p class="w-field-hint">{$_('role_pick.staff_too')}</p>{/if}
</div>

<style>
	.role-access {
		display: grid;
		gap: 8px;
		min-width: 0;
	}
	.role-access > p {
		margin: 0;
	}
</style>
