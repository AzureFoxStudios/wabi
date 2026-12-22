<script lang="ts">
	/**
	 * One yes-or-no setting of the server as a row: switch, what it means now, who changed it last, and
	 * loading, saving and failed states. `ReportHandlingRow` and `DeskVisibilityRow` give it its words.
	 */
	import { tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import { currentUser, users, serverMembers } from '$lib/socket';
	import type { createPolicySwitch, PolicySaveOutcome } from '$lib/policySwitch';
	import Switch from '../ui/Switch.svelte';

	let { id, store, label, hint, now = null, canChange }: {
		id: string;
		store: ReturnType<typeof createPolicySwitch>;
		label: string;
		hint: string;
		/** What the present setting means, as a line of its own. */
		now?: ((on: boolean) => string) | null;
		canChange: boolean;
	} = $props();

	let saving = $state(false);
	let outcome = $state<PolicySaveOutcome | null>(null);
	/** Mounts the switch anew after a save, so it always shows the server's value. */
	let switchKey = $state(0);
	let row = $state<HTMLElement | null>(null);

	const changedBy = $derived.by(() => {
		const by = $store.changedBy;
		if (by === null) return '';
		return [$currentUser, ...$users, ...$serverMembers].find((user) => user?.dbUserId === by)?.username || `#${by}`;
	});
	const changedAt = $derived.by(() => {
		const date = new Date($store.changedAt ?? NaN);
		return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
	});

	async function save(on: boolean): Promise<void> {
		if (saving || !canChange) return;
		const hadFocus = row?.contains(document.activeElement);
		saving = true;
		outcome = null;
		outcome = await store.save(on);
		saving = false;
		switchKey += 1;
		// The switch was off limits while saving, which takes the keyboard away from it.
		await tick();
		if (hadFocus && document.activeElement === document.body) row?.querySelector<HTMLElement>('[role=switch]')?.focus();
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
					checked={$store.on}
					disabled={!canChange || $store.state !== 'ready' || saving}
					onchange={(on: boolean) => void save(on)}
				/>
			{/key}
		</div>
	</div>
	{#if $store.state === 'ready' && now}<p class="now">{now($store.on)}</p>{/if}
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
	{#if saving}
		<p role="status">{$_('policy_switch.saving')}</p>
	{:else if outcome === 'saved'}
		<p role="status">{$_('policy_switch.saved')}</p>
	{:else if outcome === 'refused' || outcome === 'unsure'}
		<p class="is-error" role="alert">{$_(`policy_switch.${outcome}`)}</p>
	{/if}
</div>

<style>
	.policy-switch { display: grid; gap: 8px; padding: 12px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg); }
	.policy-switch > .w-srow { padding: 0; min-height: 0; border: 0; }
	.policy-switch > p { margin: 0; color: var(--w-mute); font: 400 calc(13px * var(--w-fs, 1))/1.5 var(--w-sans); }
	.policy-switch > .now { color: var(--w-text); }
	.policy-switch > .is-error { color: var(--w-danger); }
</style>
