<script lang="ts">
	/** Admin › People, for the owner alone: which staff member set a new password for whom, and when. */
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/socket';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { listStaffPasswordResets, type StaffPasswordReset } from '$lib/staffPasswordReset';

	/** Changes when a password was reset on this page, so that the list shows it. */
	let { revision = 0 }: { revision?: number } = $props();
	const FIRST = 10;
	const isOwner = $derived($currentUser?.highestRole?.toLowerCase() === 'owner');
	let resets = $state<StaffPasswordReset[] | null>(null);
	let failed = $state(false);
	let showAll = $state(false);
	let ticket = 0;

	const shown = $derived(resets ? (showAll ? resets : resets.slice(0, FIRST)) : []);
	const name = (username: string | null, id: number) => username ?? $_('acn.number', { values: { id } });

	async function load(server: string): Promise<void> {
		const mine = ++ticket;
		resets = null;
		failed = false;
		try {
			const token = getAuthToken(server);
			if (!token) throw new Error('signed out');
			const found = await listStaffPasswordResets(token);
			if (mine === ticket) resets = found;
		} catch (error) {
			console.warn('[Admin] password resets could not be loaded:', error);
			if (mine === ticket) failed = true;
		}
	}

	$effect(() => {
		const server = $activeServerUrl;
		void revision;
		if (server && isOwner) void load(server);
		return () => { ticket += 1; };
	});
</script>

{#if isOwner}
	<section class="resets" aria-labelledby="staff-resets-title" aria-busy={resets === null && !failed}>
		<h3 id="staff-resets-title">{$_('staff_resets.title')}</h3>
		<p>{$_('staff_resets.hint')}</p>
		{#if failed}
			<p class="is-error" role="alert">{$_('staff_resets.load_failed')} <button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => void load($activeServerUrl)}>{$_('owner_switch.retry')}</button></p>
		{:else if resets === null}
			<p role="status">{$_('staff_resets.loading')}</p>
		{:else if resets.length === 0}
			<p data-state="none">{$_('staff_resets.none')}</p>
		{:else}
			<ul>
				{#each shown as reset (reset.id)}
					<li>
						<span class="resets__who">{$_('staff_resets.row', { values: { actor: name(reset.actorUsername, reset.actorUserId), target: name(reset.targetUsername, reset.targetUserId) } })}</span>
						<small><time datetime={new Date(reset.atMs).toISOString()}>{new Date(reset.atMs).toLocaleString()}</time>{' · '}{$_(reset.noticeOpen ? 'staff_resets.open' : 'staff_resets.closed')}</small>
					</li>
				{/each}
			</ul>
			{#if resets.length > FIRST}
				<button type="button" class="w-btn w-btn--sm w-btn--quiet" aria-expanded={showAll} onclick={() => (showAll = !showAll)}>{showAll ? $_('staff_resets.show_fewer') : $_('staff_resets.show_all', { values: { count: resets.length } })}</button>
			{/if}
		{/if}
	</section>
{/if}

<style>
	.resets { display: grid; gap: 8px; margin: 24px 0 16px; }
	.resets h3 { margin: 0; font: 600 calc(14px * var(--w-fs, 1)) var(--w-sans); color: var(--w-text); }
	.resets p { margin: 0; color: var(--w-mute); font: 400 calc(13px * var(--w-fs, 1))/1.5 var(--w-sans); max-width: 72ch; }
	.resets p.is-error { color: var(--w-danger); }
	.resets ul { margin: 0; padding: 0; list-style: none; }
	.resets li { display: grid; gap: 2px; padding: 9px 0; border-top: var(--w-bw, 1px) solid var(--w-line); }
	.resets__who { min-width: 0; overflow-wrap: anywhere; color: var(--w-text); font: 400 calc(14px * var(--w-fs, 1))/1.4 var(--w-sans); }
	.resets small { color: var(--w-mute); font: 400 calc(12px * var(--w-fs, 1))/1.4 var(--w-sans); }
	.resets > button { justify-self: start; }
</style>
