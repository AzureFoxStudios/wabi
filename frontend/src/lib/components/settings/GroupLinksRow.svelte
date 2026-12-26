<script lang="ts">
	/**
	 * Settings › Admin › Who can join, for the owner: one link for a whole class, department or club.
	 * Everybody who joins with it gets that group's role. Several groups can be ticked at once; each
	 * gets a link of its own. The server counts the people and gives the role (`/api/invites`).
	 */
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { getAuthToken } from '$lib/authSession';
	import { activeServerUrl } from '$lib/serverUrl';
	import { canShareServerAddress, createGroupLink, GROUP_LINK_LIMITS, listGroupLinks, withdrawInvite, type GroupLink } from '$lib/inviteLink';
	import { listedRoles, refreshRoleHolders } from '$lib/serverRoles';

	const uid = $props.id();
	let picked = $state<string[]>([]);
	let people = $state(40);
	let days = $state(7);
	let busy = $state(false);
	let error = $state('');
	let copied = $state('');
	/** Told once, when made; kept only while this page is open. */
	let made = $state.raw<Array<{ id: string; roleId: string; link: string }>>([]);
	let links = $state.raw<GroupLink[]>([]);

	const shareable = $derived(canShareServerAddress($activeServerUrl));
	const roleName = (id: string) => $listedRoles.find((role) => role.id === id)?.name ?? $_('group_links.role_gone');
	const ready = $derived(picked.length > 0 && Number.isInteger(people) && people >= 1 && people <= GROUP_LINK_LIMITS.people && Number.isInteger(days) && days >= 1 && days <= GROUP_LINK_LIMITS.days);

	async function refresh(): Promise<void> {
		const server = $activeServerUrl;
		const token = getAuthToken(server);
		if (!token) return;
		try {
			const found = await listGroupLinks(server, token);
			if (server === $activeServerUrl) links = found;
		} catch (cause) { console.warn('[Admin] links for groups could not be read:', cause); }
	}
	onMount(() => { void refreshRoleHolders(); void refresh(); });

	async function create(): Promise<void> {
		const server = $activeServerUrl;
		const token = getAuthToken(server);
		if (busy || !ready || !token) return;
		busy = true; error = ''; copied = '';
		try {
			for (const roleId of [...picked]) {
				const one = await createGroupLink(server, token, { roleId, people, days });
				if (server !== $activeServerUrl) return;
				made = [...made, { id: one.id, roleId, link: one.link }];
				picked = picked.filter((id) => id !== roleId);
			}
		} catch (cause) {
			console.warn('[Admin] a link for a group failed:', cause);
			error = $_('ast.invite_link_failed');
		} finally {
			busy = false;
			void refresh();
		}
	}

	async function withdraw(id: string): Promise<void> {
		const server = $activeServerUrl;
		const token = getAuthToken(server);
		if (busy || !token) return;
		busy = true; error = '';
		try {
			await withdrawInvite(server, token, id);
			made = made.filter((one) => one.id !== id);
			links = links.filter((one) => one.id !== id);
		} catch (cause) {
			console.warn('[Admin] a link could not be withdrawn:', cause);
			error = $_('group_links.withdraw_failed');
		} finally { busy = false; }
	}

	async function copy(id: string, text: string): Promise<void> {
		error = '';
		try { await navigator.clipboard.writeText(text); copied = id; }
		catch { error = $_('group_links.copy_failed'); }
	}
</script>

<div class="w-srow group-links">
	<div class="w-srow__text">
		<p class="w-srow__label" id="{uid}-label">{$_('group_links.title')}</p>
		<p class="w-srow__hint">
			{#if !shareable}{$_('ast.invite_link_address', { values: { address: $activeServerUrl } })}
			{:else if !$listedRoles.length}{$_('group_links.no_roles')}
			{:else}{$_('group_links.hint')}{/if}
		</p>
		{#if shareable && $listedRoles.length}
			<fieldset disabled={busy} aria-labelledby="{uid}-label">
				<div class="roles">
					{#each $listedRoles as role (role.id)}
						<label><input type="checkbox" class="w-check" value={role.id} bind:group={picked} />{role.name}</label>
					{/each}
				</div>
				<div class="numbers">
					<label>{$_('group_links.people')}<input class="w-field" type="number" min="1" max={GROUP_LINK_LIMITS.people} bind:value={people} /></label>
					<label>{$_('group_links.days')}<input class="w-field" type="number" min="1" max={GROUP_LINK_LIMITS.days} bind:value={days} /></label>
				</div>
				<button type="button" class="w-btn" disabled={!ready} aria-busy={busy} onclick={create}>{$_('group_links.create', { values: { count: picked.length } })}</button>
			</fieldset>
		{/if}
		{#if made.length}
			<p class="w-srow__hint" role="status">{$_('group_links.once')}</p>
			<ul>
				{#each made as one (one.id)}
					<li>
						<span class="name">{roleName(one.roleId)}</span>
						<input class="w-field" type="text" readonly value={one.link} aria-label={$_('group_links.link_for', { values: { name: roleName(one.roleId) } })} onfocus={(event) => event.currentTarget.select()} />
						<button type="button" class="w-btn w-btn--sm" onclick={() => copy(one.id, one.link)}>{copied === one.id ? $_('host_page.copied') : $_('ast.invite_link_copy')}</button>
					</li>
				{/each}
			</ul>
			{#if made.length > 1}
				<button type="button" class="w-btn w-btn--sm" onclick={() => copy('all', made.map((one) => `${roleName(one.roleId)}: ${one.link}`).join('\n'))}>{copied === 'all' ? $_('host_page.copied') : $_('group_links.copy_all')}</button>
			{/if}
		{/if}
		{#if links.length}
			<p class="w-srow__hint">{$_('group_links.open_now')}</p>
			<ul>
				{#each links as one (one.id)}
					<li>
						<span class="name">{roleName(one.roleId)}</span>
						<span class="w-srow__hint count">{$_('group_links.count', { values: { used: one.used, uses: one.uses, date: new Date(one.expiresAt).toLocaleString() } })}</span>
						<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={busy} onclick={() => withdraw(one.id)} aria-label={$_('group_links.withdraw_for', { values: { name: roleName(one.roleId) } })}>{$_('group_links.withdraw')}</button>
					</li>
				{/each}
			</ul>
		{/if}
		{#if error}<p class="problem" role="alert">{error}</p>{/if}
	</div>
</div>

<style>
	.group-links .w-srow__text { display: grid; gap: 8px; flex: 1; min-width: 0; }
	fieldset { display: grid; gap: 10px; margin: 0; padding: 0; border: 0; justify-items: start; }
	.roles { display: flex; flex-wrap: wrap; gap: 6px 16px; max-height: 220px; overflow-y: auto; }
	.roles label { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; }
	.numbers { display: flex; flex-wrap: wrap; gap: 12px; }
	.numbers label { display: grid; gap: 4px; font: var(--w-t-small); }
	.numbers input { width: 120px; }
	ul { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
	li { display: grid; grid-template-columns: minmax(72px, 120px) minmax(0, 1fr) auto; gap: 8px; align-items: center; }
	.name { overflow-wrap: anywhere; }
	.problem { margin: 0; color: var(--w-danger); }
	@media (max-width: 650px) { li { grid-template-columns: minmax(0, 1fr) auto; } li input, .count { grid-column: 1 / -1; grid-row: 2; } }
</style>
