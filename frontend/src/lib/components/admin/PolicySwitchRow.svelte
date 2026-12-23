<script lang="ts">
	/**
	 * One yes-or-no setting of the server as a row: switch, what it means now, who changed it last, and
	 * loading, saving and failed states. The rows that use it give it its words.
	 */
	import { tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import { currentUser, users, serverMembers } from '$lib/socket';
	import type { createPolicySwitch, PolicySaveOutcome } from '$lib/policySwitch';
	import Switch from '../ui/Switch.svelte';

	let { id, store, label, hint, now = null, warning = null, askPassword = false, canChange }: {
		id: string;
		store: ReturnType<typeof createPolicySwitch>;
		label: string;
		hint: string;
		/** What the present setting means, as a line of its own. */
		now?: ((on: boolean) => string) | null;
		/** What to know before changing it; always shown. */
		warning?: string | null;
		/** The server wants the owner's password to turn it on. */
		askPassword?: boolean;
		canChange: boolean;
	} = $props();

	let saving = $state(false);
	let outcome = $state<PolicySaveOutcome | null>(null);
	/** Mounts the switch anew after a save, so it always shows the server's value. */
	let switchKey = $state(0);
	let row = $state<HTMLElement | null>(null);
	/** "On" was chosen and waits for the password. */
	let asking = $state(false);
	let password = $state('');
	let passwordInput = $state<HTMLInputElement | null>(null);

	const changedBy = $derived.by(() => {
		const by = $store.changedBy;
		if (by === null) return '';
		return [$currentUser, ...$users, ...$serverMembers].find((user) => user?.dbUserId === by)?.username || `#${by}`;
	});
	const changedAt = $derived.by(() => {
		const date = new Date($store.changedAt ?? NaN);
		return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
	});

	async function choose(on: boolean): Promise<void> {
		if (!askPassword || !on) return save(on);
		outcome = null;
		asking = true;
		await tick();
		passwordInput?.focus();
	}
	async function stopAsking(): Promise<void> {
		asking = false;
		password = '';
		switchKey += 1;
		await tick();
		row?.querySelector<HTMLElement>('[role=switch]')?.focus();
	}
	function sendPassword(event: SubmitEvent): void {
		event.preventDefault();
		// Used once and never kept.
		const typed = password;
		password = '';
		if (typed) void save(true, typed);
	}

	async function save(on: boolean, ownPassword?: string): Promise<void> {
		if (saving || !canChange) return;
		const hadFocus = row?.contains(document.activeElement);
		saving = true;
		outcome = null;
		outcome = await store.save(on, ownPassword);
		saving = false;
		const again = outcome === 'wrong_password' || (typeof outcome === 'object' && outcome !== null);
		if (!again) asking = false;
		switchKey += 1;
		// The switch was off limits while saving, which takes the keyboard away from it.
		await tick();
		if (again) passwordInput?.focus();
		else if (hadFocus && document.activeElement === document.body) row?.querySelector<HTMLElement>('[role=switch]')?.focus();
	}
</script>

<div bind:this={row} class="policy-switch" data-setting={id} aria-busy={$store.state === 'loading' || saving}>
	<div class="w-srow">
		<div class="w-srow__text">
			<p class="w-srow__label" id={`${id}-label`}>{label}</p>
			<p class="w-srow__hint" id={`${id}-hint`}>{hint}</p>
		</div>
		<div class="w-srow__control">
			{#key switchKey}
				<Switch
					labelledby={`${id}-label`}
					describedby={`${id}-hint`}
					checked={asking || $store.on}
					disabled={!canChange || $store.state !== 'ready' || saving}
					onchange={(on: boolean) => void (asking ? stopAsking() : choose(on))}
				/>
			{/key}
		</div>
	</div>
	{#if $store.state === 'ready' && now}<p class="now">{now($store.on)}</p>{/if}
	{#if warning}<p class="now">{warning}</p>{/if}
	{#if !canChange}<p>{$_('policy_switch.owner_only')}</p>{/if}
	{#if $store.state === 'loading'}
		<p role="status">{$_('policy_switch.loading')}</p>
	{:else if $store.state === 'error'}
		<p class="is-error" role="alert">
			{$_('policy_switch.load_failed')}
			<button type="button" class="w-btn w-btn--sm" onclick={() => void store.refresh()}>{$_('common.retry')}</button>
		</p>
	{:else if changedBy || changedAt}
		<p>{$_('policy_switch.changed', { values: { name: changedBy || '?', when: changedAt || '?' } })}</p>
	{/if}
	{#if asking}
		<form onsubmit={sendPassword}>
			<label for={`${id}-password`}>{$_('rnp.peer_password')}</label>
			<input bind:this={passwordInput} id={`${id}-password`} class="w-field" type="password" autocomplete="current-password" bind:value={password} disabled={saving} required />
			<div class="choices">
				<button type="submit" class="w-btn w-btn--sm w-btn--primary" disabled={saving || !password}>{$_('rnp.peer_confirm')}</button>
				<button type="button" class="w-btn w-btn--sm" disabled={saving} onclick={() => void stopAsking()}>{$_('common.cancel')}</button>
			</div>
		</form>
	{/if}
	{#if saving}
		<p role="status">{$_('policy_switch.saving')}</p>
	{:else if outcome === 'saved'}
		<p role="status">{$_('policy_switch.saved')}</p>
	{:else if outcome === 'wrong_password'}
		<p class="is-error" role="alert">{$_('rnp.peer_wrong_password')}</p>
	{:else if typeof outcome === 'object' && outcome}
		<p class="is-error" role="alert">{outcome.wait}</p>
	{:else if outcome === 'refused' || outcome === 'unsure'}
		<p class="is-error" role="alert">{$_(`policy_switch.${outcome}`)}</p>
	{/if}
</div>

<style>
	.policy-switch { display: grid; gap: 8px; padding: 12px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg); }
	.policy-switch > .w-srow { padding: 0; min-height: 0; border: 0; }
	.policy-switch > p { margin: 0; color: var(--w-mute); font: 400 calc(13px * var(--w-fs, 1))/1.5 var(--w-sans); }
	.policy-switch form { display: grid; gap: 6px; justify-items: start; }
	.policy-switch label { color: var(--w-text); font: 600 calc(13px * var(--w-fs, 1)) var(--w-sans); }
	.policy-switch input { width: min(100%, 320px); }
	.choices { display: flex; flex-wrap: wrap; gap: 8px; }
	.policy-switch > .now { color: var(--w-text); }
	.policy-switch > .is-error { color: var(--w-danger); }
</style>
