<script lang="ts">
	/**
	 * Admin › People: whether a new name may look like another account's (`account_names`), and, for
	 * the owner alone, which existing accounts look alike. Nobody is renamed from here.
	 */
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/socket';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { listNameClashes, saveAdminPolicy, type NameClashGroup } from '$lib/api/admin';
	import { accountNamesPolicy } from '$lib/accountNamesPolicy';
	import OwnerSwitchRow from './OwnerSwitchRow.svelte';

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	let groups = $state<NameClashGroup[] | null>(null);
	let failed = $state(false);
	let ticket = 0;

	async function load(server: string): Promise<void> {
		const mine = ++ticket;
		groups = null;
		failed = false;
		try {
			const token = getAuthToken(server);
			if (!token) throw new Error('signed out');
			const found = await listNameClashes(token);
			if (mine === ticket) groups = found;
		} catch (error) {
			console.warn('[Admin] look-alike names could not be loaded:', error);
			if (mine === ticket) failed = true;
		}
	}

	$effect(() => {
		const server = $activeServerUrl;
		if (server && isOwner) void load(server);
		return () => { ticket += 1; };
	});
</script>

<section class="names" aria-label={$_('acn.title')}>
	<OwnerSwitchRow
		id="account-names"
		policy={accountNamesPolicy}
		isOn={(relaxed) => !relaxed}
		label={$_('acn.label')}
		hint={$_($accountNamesPolicy.relaxed ? 'acn.hint_relaxed' : 'acn.hint')}
		save={(token, on) => saveAdminPolicy(token, 'account_names', { refuseLookAlikes: on })}
	/>
	{#if isOwner}
		<div class="names__list" aria-busy={groups === null && !failed}>
			<h3 id="names-clashes">{$_('acn.clashes')}</h3>
			{#if failed}
				<p class="is-error" role="alert">{$_('acn.load_failed')} <button type="button" class="w-btn w-btn--quiet" onclick={() => void load($activeServerUrl)}>{$_('owner_switch.retry')}</button></p>
			{:else if groups === null}
				<p role="status">{$_('acn.loading')}</p>
			{:else if groups.length === 0}
				<p>{$_('acn.none')}</p>
			{:else}
				<p>{$_('acn.note')}</p>
				<ul aria-labelledby="names-clashes">
					{#each groups as group (group.accounts.map((account) => account.userId).join('-'))}
						<li>
							{#each group.accounts as account (account.userId)}
								<span class="names__account"><bdi>{account.username}</bdi> <small>{#if account.handle}<bdi>@{account.handle}</bdi>{' · '}{/if}{$_('acn.number', { values: { id: account.userId } })}{#if !account.isActive}{' · '}{$_('acn.inactive')}{/if}</small></span>
							{/each}
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	{/if}
</section>

<style>
	.names { display: grid; gap: 14px; margin-bottom: 16px; }
	.names__list { display: grid; gap: 8px; }
	.names__list h3 { margin: 0; font: 600 calc(14px * var(--w-fs, 1)) var(--w-sans); color: var(--w-text); }
	.names__list p { margin: 0; color: var(--w-mute); font: 400 calc(13px * var(--w-fs, 1))/1.5 var(--w-sans); }
	.names__list p.is-error { color: var(--w-danger); }
	.names__list ul { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
	.names__list li { display: flex; flex-wrap: wrap; gap: 4px 18px; min-width: 0; padding: 10px 12px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(10px * var(--w-rs, 1)); }
	.names__account { min-width: 0; overflow-wrap: anywhere; color: var(--w-text); font: 600 calc(14px * var(--w-fs, 1)) var(--w-sans); }
	.names__account small { color: var(--w-mute); font: 400 calc(12px * var(--w-fs, 1)) var(--w-sans); }
</style>
