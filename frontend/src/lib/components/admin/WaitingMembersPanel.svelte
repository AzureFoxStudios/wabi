<script lang="ts">
	/**
	 * Admin › People: who joined and has no listed role yet, and a role for several of them at once.
	 * With it on, those members read in Welcome that staff will add them.
	 */
	import { _ } from '$lib/i18n';
	import { activeServerUrl, getServerUrl } from '$lib/serverUrl';
	import { channelAccessPolicyVersion } from '$lib/channelAccessPolicyVersion';
	import { heldRoleIds, listedRoles, refreshRoleHolders, setMemberRoles, setMembersWait, waitingMembers, type WaitingMembers } from '$lib/serverRoles';
	import Switch from '../ui/Switch.svelte';

	let list = $state.raw<WaitingMembers | null>(null);
	let picked = $state<number[]>([]);
	let roleId = $state('');
	let busy = $state(false);
	let failure = $state('');
	let done = $state('');
	let ticket = 0;

	async function load(): Promise<void> {
		const mine = ++ticket;
		try {
			const [found] = await Promise.all([waitingMembers(), refreshRoleHolders()]);
			if (mine !== ticket) return;
			list = found;
			picked = picked.filter((id) => found.members.some((member) => member.userId === id));
		} catch (error) {
			// An older server has no such list.
			console.warn('[Admin] waiting members could not be loaded:', error);
			if (mine === ticket) list = null;
		}
	}
	$effect(() => {
		void $activeServerUrl; void $channelAccessPolicyVersion;
		if (!busy) void load();
	});

	async function toggle(on: boolean): Promise<void> {
		if (busy) return;
		busy = true; failure = ''; done = '';
		try { await setMembersWait(on); await load(); }
		catch { failure = $_('waiting_members.save_failed'); }
		finally { busy = false; }
	}

	async function give(): Promise<void> {
		if (busy || !roleId || !picked.length) return;
		const server = getServerUrl();
		const role = $listedRoles.find((one) => one.id === roleId);
		busy = true; failure = ''; done = '';
		let given = 0;
		try {
			for (const id of [...picked]) {
				if (getServerUrl() !== server) return;
				// Somebody else on the staff may have given them a role meanwhile.
				await setMemberRoles(id, [...new Set([...heldRoleIds(id), roleId])]);
				picked = picked.filter((one) => one !== id);
				given++;
			}
		} catch (error) {
			failure = error instanceof Error ? error.message : $_('waiting_members.save_failed');
		} finally {
			busy = false;
			if (given) done = $_('waiting_members.given', { values: { count: given, name: role?.name ?? '' } });
			await load();
		}
	}
</script>

{#if list}
	<section class="sc-panel waiting" aria-labelledby="waiting-members-title" aria-busy={busy}>
		<div class="head">
			<div>
				<h3 id="waiting-members-title">{list.on ? $_('waiting_members.title_count', { values: { count: list.total } }) : $_('waiting_members.title')}</h3>
				<p id="waiting-members-hint">{$_('waiting_members.hint')}</p>
			</div>
			<Switch labelledby="waiting-members-title" describedby="waiting-members-hint" checked={list.on} disabled={busy} onchange={(on) => void toggle(on)} />
		</div>
		{#if list.on}
			{#if !list.members.length}<p>{$_('waiting_members.none')}</p>
			{:else if !$listedRoles.length}<p>{$_('waiting_members.no_roles')}</p>
			{:else}
				<ul>
					{#each list.members as member (member.userId)}
						<li><label><input type="checkbox" class="w-check" value={member.userId} bind:group={picked} disabled={busy} /><span>{member.username}{#if member.handle}<small>@{member.handle}</small>{/if}</span><time datetime={new Date(member.joinedAt).toISOString()}>{new Date(member.joinedAt).toLocaleDateString()}</time></label></li>
					{/each}
				</ul>
				{#if list.total > list.members.length}<p>{$_('waiting_members.more', { values: { count: list.total - list.members.length } })}</p>{/if}
				<div class="give">
					<select class="w-field" bind:value={roleId} disabled={busy} aria-label={$_('waiting_members.role')}>
						<option value="">{$_('waiting_members.role')}</option>
						{#each $listedRoles as role (role.id)}<option value={role.id}>{role.name}</option>{/each}
					</select>
					<button type="button" class="w-btn w-btn--primary" disabled={busy || !roleId || !picked.length} onclick={give}>{$_('waiting_members.give', { values: { count: picked.length } })}</button>
				</div>
			{/if}
		{/if}
		{#if done}<p role="status">{done}</p>{/if}
		{#if failure}<p class="is-error" role="alert">{failure}</p>{/if}
	</section>
{/if}

<style>
	.waiting { display: grid; gap: 12px; }
	.head { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 16px; align-items: start; }
	h3, p { margin: 0; }
	ul { max-height: 320px; margin: 0; padding: 0; overflow-y: auto; list-style: none; border-block: var(--w-bw) solid var(--w-line); }
	label { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 10px; align-items: center; min-height: 44px; }
	label span { overflow-wrap: anywhere; }
	small, time { color: var(--w-mute); font: var(--w-t-small); }
	small { margin-inline-start: 6px; }
	.give { display: flex; flex-wrap: wrap; gap: 8px; }
	.give select { flex: 0 1 240px; }
	.is-error { color: var(--w-danger); }
</style>
