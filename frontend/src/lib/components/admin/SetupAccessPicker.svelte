<!--
	Who can open a room in a community plan: the same pick-list as a channel's settings.
	Nothing picked in a folder is the folder's people. One of the picked roles is enough.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import PickList from '../ui/PickList.svelte';
	import { accessRoles, roleAccess, type Access } from '$lib/communityBlueprint';
	import type { PickChoice } from '../ui/PickList.svelte';

	interface Props {
		access: Access | undefined;
		roles: { key: string; name: string }[];
		label: string;
		inFolder?: boolean;
		onchange: (access: Access | undefined) => void;
	}
	let { access, roles, label, inFolder = false, onchange }: Props = $props();

	const RANKS = ['everyone', 'members', 'moderators', 'admins'] as const;
	const held = $derived(accessRoles(access));
	const names = $derived(new Map(roles.map((role) => [role.key, role.name])));

	const picked = $derived.by((): PickChoice[] => {
		if (!access) return [];
		if (held.length) return held.map((key) => ({ id: key, label: names.get(key) || key }));
		return [{ id: access.who, label: $_(`community_setup.who_${access.who}`) }];
	});

	function find(query: string): PickChoice[] {
		const words = query.trim().toLocaleLowerCase();
		return [
			...(inFolder && access ? [{ id: 'folder', label: $_('community_setup.as_folder') }] : []),
			...RANKS.filter((who) => access?.who !== who).map((who) => ({ id: who, label: $_(`community_setup.who_${who}`) })),
			...roles.filter((role) => role.name && !held.includes(role.key)).map((role) => ({ id: `role:${role.key}`, label: role.name }))
		].filter((choice) => choice.label.toLocaleLowerCase().includes(words));
	}

	function pick(id: string) {
		if (id === 'folder') return onchange(undefined);
		if ((RANKS as readonly string[]).includes(id)) return onchange({ who: id } as Access);
		const key = id.startsWith('role:') ? id.slice(5) : id;
		onchange(roleAccess(held.includes(key) ? held : [...held, key]));
	}
	function drop(id: string) {
		if ((RANKS as readonly string[]).includes(id) || !held.length) return onchange(inFolder ? undefined : { who: 'members' });
		const next = held.filter((key) => key !== id);
		onchange(next.length ? roleAccess(next) : inFolder ? undefined : { who: 'members' });
	}
</script>

<PickList
	{label}
	{picked}
	{find}
	placeholder={$_('role_pick.find')}
	emptyText={inFolder ? $_('community_setup.as_folder') : $_('community_setup.who_members')}
	noneText={(query) => $_('role_pick.none', { values: { query } })}
	onpick={pick}
	ondrop={drop}
/>
{#if held.length > 1}<p class="w-field-hint">{$_('community_setup.who_roles', { values: { names: held.map((key) => names.get(key) || key).reduce((first, second) => $_('community_setup.or', { values: { first, second } })) } })}</p>{/if}
{#if held.length}<p class="w-field-hint">{$_('role_pick.staff_too')}</p>{/if}
