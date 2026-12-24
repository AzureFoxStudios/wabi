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

<section class="sc-panel admins-mode" aria-busy={$safetyRulesForAdmins.state === 'loading' || saving !== null}>
	<h3 id="safety-admins-mode">{$_('safety.admins_mode_label')}</h3>
	{#if $safetyRulesForAdmins.state === 'error'}
		<p class="note is-error" role="alert">{$_('safety.admins_mode_load_failed')}
			<button type="button" class="w-btn w-btn--sm" onclick={() => void safetyRulesForAdmins.refresh()}>{$_('rnp.peer_retry')}</button></p>
	{:else if $safetyRulesForAdmins.state === 'loading' && !saving}
		<p class="note" role="status">{$_('safety.admins_mode_loading')}</p>
	{:else if isOwner}
		{#key drawn}
			<div class="choices" role="radiogroup" aria-labelledby="safety-admins-mode" aria-describedby="safety-admins-hint">
				{#each SAFETY_ADMINS_MODES as mode (mode)}
					<label class="w-choice choice">
						<input class="w-radio" type="radio" name="safety-admins-mode" value={mode} checked={shown === mode} disabled={saving !== null} onchange={() => void choose(mode)} />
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
	p { margin: 0; }
	.choices { border-bottom: var(--w-bw) solid var(--w-line); }
	.choice { display: flex; gap: 10px; align-items: flex-start; min-height: 44px; padding: 10px 0; border-top: var(--w-bw) solid var(--w-line); box-sizing: border-box; }
	.choice input { flex: none; margin-top: 2px; }
	.choice > span { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
	.choice strong, .current strong { color: var(--w-text); font: var(--w-t-label); }
	.choice > span > span, .note { color: var(--w-mute); font: var(--w-t-small); }
	.note.is-error { color: var(--w-danger); }
</style>
