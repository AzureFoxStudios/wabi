<script lang="ts">
	/**
	 * Admin › Safety: how safety rules treat admins (`safety_rules_for_admins`). The owner picks one
	 * of three and it is saved at once, without a password; other admins read the choice.
	 */
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/socket';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { saveAdminPolicy } from '$lib/api/admin';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { SAFETY_ADMINS_MODES, safetyRulesForAdmins, type SafetyAdminsMode } from '$lib/safetyRulesForAdmins';

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	let saving = $state<SafetyAdminsMode | null>(null);
	let note = $state<'saved' | 'error' | null>(null);
	/** Draws the radios again after a failed save, so they show the server's value. */
	let drawn = $state(0);
	const shown = $derived(saving ?? $safetyRulesForAdmins.mode);

	onMount(() => { void safetyRulesForAdmins.refresh(); });

	async function choose(mode: SafetyAdminsMode): Promise<void> {
		if (!isOwner || saving || mode === $safetyRulesForAdmins.mode) return;
		const server = $activeServerUrl;
		saving = mode;
		note = null;
		try {
			await ensureFreshAccessToken(server);
			const bearer = getAuthToken(server);
			if (!bearer) throw new Error('signed out');
			await saveAdminPolicy(bearer, 'safety_rules_for_admins', { mode });
			if (server === $activeServerUrl) note = 'saved';
		} catch (error) {
			console.warn('[Admin] safety_rules_for_admins save failed:', error);
			if (server === $activeServerUrl) note = 'error';
		} finally {
			if (server === $activeServerUrl) await safetyRulesForAdmins.refresh();
			saving = null;
			drawn += 1;
		}
	}
</script>

<section class="admins-mode" aria-busy={$safetyRulesForAdmins.state === 'loading' || saving !== null}>
	<h3 id="safety-admins-mode">{$_('safety.admins_mode_label')}</h3>
	{#if $safetyRulesForAdmins.state === 'error'}
		<p class="note is-error" role="alert">{$_('safety.admins_mode_load_failed')}
			<button type="button" onclick={() => void safetyRulesForAdmins.refresh()}>{$_('rnp.peer_retry')}</button></p>
	{:else if $safetyRulesForAdmins.state === 'loading' && !saving}
		<p class="note" role="status">{$_('safety.admins_mode_loading')}</p>
	{:else if isOwner}
		{#key drawn}
			<div class="choices" role="radiogroup" aria-labelledby="safety-admins-mode" aria-describedby="safety-admins-hint">
				{#each SAFETY_ADMINS_MODES as mode (mode)}
					<label class="choice" class:is-on={shown === mode}>
						<input type="radio" name="safety-admins-mode" value={mode} checked={shown === mode} disabled={saving !== null} onchange={() => void choose(mode)} />
						<span><strong>{$_(`safety.admins_mode_${mode}`)}</strong><span>{$_(`safety.admins_mode_${mode}_desc`)}</span></span>
					</label>
				{/each}
			</div>
		{/key}
	{:else}
		<p class="current"><strong>{$_(`safety.admins_mode_${shown}`)}</strong> {$_(`safety.admins_mode_${shown}_desc`)}</p>
		<p class="note">{$_('safety.admins_mode_owner_only')}</p>
	{/if}
	<p class="note" id="safety-admins-hint">{$_('safety.admins_mode_hint')}</p>
	{#if note}<p class="note" class:is-error={note === 'error'} role={note === 'error' ? 'alert' : 'status'}>{$_(`safety.admins_mode_${note}`)}</p>{/if}
</section>

<style>
	.admins-mode { display: grid; gap: 10px; min-width: 0; padding: 16px; border: 1px solid var(--w-line-strong); border-radius: 15px; background: var(--w-bg2); }
	h3, p { margin: 0; }
	h3 { font-size: 1rem; }
	.choices { display: grid; gap: 8px; }
	.choice { display: flex; gap: 10px; align-items: flex-start; min-height: 44px; padding: 10px 12px; border: 1px solid var(--w-line); border-radius: 10px; cursor: pointer; }
	.choice.is-on { border-color: var(--w-accent); background: var(--w-raise); }
	.choice:focus-within { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.choice input { flex: none; margin: 3px 0 0; accent-color: var(--w-accent); }
	.choice > span { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
	.choice > span > span, .note { color: var(--w-mute); font-size: .86rem; line-height: 1.5; }
	.note.is-error { color: var(--w-danger); }
	button { min-height: 34px; padding: 6px 12px; border: 1px solid var(--w-line-strong); border-radius: 9px; background: var(--w-bg); color: var(--w-text); font: inherit; cursor: pointer; }
</style>
