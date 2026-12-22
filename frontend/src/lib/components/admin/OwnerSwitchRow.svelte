<script lang="ts">
	/**
	 * One yes/no setting that only the owner changes, with no password question. Admins read it.
	 * A save that fails puts the switch back to what the server holds.
	 */
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/socket';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import type { OwnerPolicyStore } from '$lib/ownerPolicyStore';
	import Switch from '../ui/Switch.svelte';

	let { id, policy, isOn, label, hint, save }: {
		id: string;
		policy: OwnerPolicyStore;
		/** What the switch shows for the stored value. */
		isOn: (relaxed: boolean) => boolean;
		label: string;
		hint: string;
		save: (token: string, on: boolean) => Promise<unknown>;
	} = $props();

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const isStaff = $derived(isOwner || $currentUser?.highestRole === 'admin');
	const on = $derived(isOn($policy.relaxed));
	let saving = $state(false);
	let note = $state<{ text: string; error: boolean } | null>(null);
	/** Re-mounts the Switch after a save, so it always shows the server's value. */
	let switchKey = $state(0);

	$effect(() => { $activeServerUrl; note = null; });

	async function change(next: boolean): Promise<void> {
		if (!isOwner || saving) return;
		const server = $activeServerUrl;
		saving = true;
		note = null;
		try {
			await ensureFreshAccessToken(server);
			const token = getAuthToken(server);
			if (!token) throw new Error('signed out');
			await save(token, next);
			if (server === $activeServerUrl) note = { text: $_('owner_switch.saved'), error: false };
		} catch (error) {
			console.warn(`[Admin] ${id} save failed:`, error);
			if (server === $activeServerUrl) note = { text: $_('owner_switch.save_failed'), error: true };
		} finally {
			saving = false;
			if (server === $activeServerUrl) {
				await policy.refresh();
				switchKey += 1;
			}
		}
	}
</script>

{#if isStaff}
	<div class="owner-switch" aria-busy={$policy.state === 'loading' || saving}>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="{id}-label">{label}</p>
				<p class="w-srow__hint" id="{id}-hint">{hint}{#if !isOwner}{' '}{$_('owner_switch.owner_only')}{/if}</p>
			</div>
			<div class="w-srow__control">
				{#if $policy.state === 'error'}
					<span class="owner-switch__note">{$_('owner_switch.unknown')}</span>
				{:else if isOwner}
					{#key `${switchKey}-${on}`}
						<Switch labelledby="{id}-label" describedby="{id}-hint" checked={on} disabled={saving || $policy.state !== 'ready'} onchange={(next) => void change(next)} />
					{/key}
				{:else if $policy.state === 'ready'}
					<span class="owner-switch__note">{$_(on ? 'owner_switch.on' : 'owner_switch.off')}</span>
				{/if}
			</div>
		</div>
		{#if $policy.state === 'error'}
			<p class="owner-switch__note is-error" role="alert">{$_('owner_switch.load_failed')} <button type="button" class="w-btn w-btn--quiet" onclick={() => void policy.refresh()}>{$_('owner_switch.retry')}</button></p>
		{:else if saving}
			<p class="owner-switch__note" role="status">{$_('owner_switch.saving')}</p>
		{:else if note}
			<p class="owner-switch__note" class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>
		{/if}
	</div>
{/if}

<style>
	.owner-switch { display: grid; gap: 8px; margin-bottom: 14px; }
	.owner-switch__note { margin: 0; color: var(--w-mute); font: 400 calc(13px * var(--w-fs, 1))/1.5 var(--w-sans); }
	.owner-switch__note.is-error { color: var(--w-danger); }
</style>
