<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import SafetyAdminsModeRow from './SafetyAdminsModeRow.svelte';
	import { safetyActionScopeKey } from './timeoutScope';
	import type { SafetyRule, SafetyRulesPolicy, SafetyRuleAction, SafetyRuleMatch } from '../../../../../shared/adminPolicyContracts';

	let policy: SafetyRulesPolicy = $state({ enabled: false, rules: [], defaultFlagChannelId: null });
	let loading = $state(true);
	/** Without the stored rules on screen, a save would replace them with nothing. */
	let loaded = $state(false);
	let saving = $state(false);
	let error = $state('');
	let saved = $state('');

	const actions: Array<{ value: SafetyRuleAction; label: string }> = [
		{ value: 'flag', label: $_('safety.action_flag') }, { value: 'delete', label: $_('safety.action_delete') },
		{ value: 'warn', label: $_('safety.action_warn') }, { value: 'timeout', label: $_('safety.action_timeout') }, { value: 'ban', label: $_('safety.action_ban') }
	];
	const matches: Array<{ value: SafetyRuleMatch; label: string }> = [
		{ value: 'contains', label: $_('safety.match_contains') }, { value: 'equals', label: $_('safety.match_equals') },
		{ value: 'starts_with', label: $_('safety.match_starts_with') }, { value: 'ends_with', label: $_('safety.match_ends_with') }
	];

	function token() { return getAuthToken($activeServerUrl); }
	async function request(init: RequestInit = {}) {
		const auth = token(); if (!auth) throw new Error($_('safety.sign_in_again'));
		const response = await fetch(`${$activeServerUrl}/api/server-center/safety`, {
			...init, credentials: 'include', headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) }
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(data.error || $_('safety.request_failed', { values: { status: response.status } }));
		return data;
	}
	async function load() { loading = true; error = ''; try { policy = (await request()).policy; loaded = true; } catch (cause) { error = cause instanceof Error ? cause.message : $_('safety.load_failed'); } finally { loading = false; } }
	async function save() { saving = true; error = ''; saved = ''; try { policy = (await request({ method: 'PUT', body: JSON.stringify(policy) })).policy; saved = $_(policy.enabled || !policy.rules.length ? 'safety.rules_saved' : 'safety.rules_saved_paused'); } catch (cause) { error = cause instanceof Error ? cause.message : $_('safety.save_failed'); } finally { saving = false; } }
	function addRule() {
		// Whoever writes the first rule wants it to work; the switch for all of them starts off.
		if (!policy.rules.length) policy.enabled = true;
		policy.rules = [...policy.rules, { id: crypto.randomUUID(), enabled: true, name: $_('safety.new_rule'), pattern: '', match: 'contains', caseSensitive: false, action: 'flag', timeoutMinutes: 10, reason: null }];
	}
	function removeRule(id: string) { policy.rules = policy.rules.filter(rule => rule.id !== id); }
	function ruleSentence(rule: SafetyRule) {
		const action = actions.find(item => item.value === rule.action)?.label ?? rule.action;
		return $_('safety.rule_sentence', { values: { match: (matches.find(item => item.value === rule.match)?.label ?? rule.match).replace('_', ' '), pattern: rule.pattern || '…', action } });
	}
	onMount(() => { void load(); });
</script>

<div class="safety-center">
	<section class="sc-hero">
		<div><h2>{$_('safety.hero_title')}</h2><p>{$_('safety.hero_desc')} <code>{$_('safety.example_rule')}</code>.</p></div>
		<label class="master"><input type="checkbox" bind:checked={policy.enabled} disabled={!loaded} /><span>{$_('safety.rules_switch')}</span></label>
	</section>
	<section class="sc-note"><strong>{$_('safety.principle_title')}</strong><span>{$_('safety.principle_desc')}</span></section>
	<section class="sc-note"><strong>{$_('safety.scope_title')}</strong><span>{$_('safety.scope_desc_1')} <b>{$_('pc.eyebrow')}</b>{$_('safety.scope_desc_2')}</span></section>
	<SafetyAdminsModeRow />
	{#if error}<div class="sc-error" role="alert">{error}</div>{/if}
	{#if saved}<div class="sc-note" role="status">{saved}</div>{/if}
	{#if loading}<p>{$_('safety.loading')}</p>{:else if !loaded}<p><button type="button" class="w-btn w-btn--sm" onclick={load}>{$_('common.retry')}</button></p>{:else}
		<div class="toolbar"><div><strong>{$_('safety.rules_count', { values: { count: policy.rules.length } })}</strong><span>{$_('safety.first_match')}</span></div><button type="button" class="w-btn w-btn--sm" onclick={addRule}>{$_('safety.add_rule')}</button></div>
		<div class="rules">
			{#each policy.rules as rule (rule.id)}
				<article class:disabled={!rule.enabled}>
					<header><label class="toggle"><input type="checkbox" bind:checked={rule.enabled}/><span>{rule.enabled ? $_('audio_settings.on') : $_('audio_settings.off')}</span></label><input class="w-field name" bind:value={rule.name} maxlength="80" aria-label={$_('safety.rule_name_label')}/><button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => removeRule(rule.id)}>{$_('profile_settings.remove')}</button></header>
					<div class="sentence">{ruleSentence(rule)}</div>
					<div class="grid">
						<label><span>{$_('safety.match')}</span><select class="w-field" bind:value={rule.match}>{#each matches as item}<option value={item.value}>{item.label}</option>{/each}</select></label>
						<label class="pattern"><span>{$_('safety.text_word')}</span><input class="w-field" bind:value={rule.pattern} maxlength="500" placeholder={$_('safety.pattern_placeholder')}/></label>
						<label><span>{$_('ffxiv.kind_action')}</span><select class="w-field" bind:value={rule.action}>{#each actions as item}<option value={item.value}>{item.label}</option>{/each}</select></label>
						{#if rule.action === 'timeout'}<label><span>{$_('safety.minutes')}</span><input class="w-field" type="number" min="1" max="10080" bind:value={rule.timeoutMinutes}/></label>{/if}
					</div>
					<div class="options"><label><input type="checkbox" bind:checked={rule.caseSensitive}/> {$_('safety.case_sensitive')}</label><label class="reason"><span>{$_('safety.reason_staff')}</span><input class="w-field" bind:value={rule.reason} maxlength="280" placeholder={$_('payment_sheet.optional')}/></label></div>
					{#if safetyActionScopeKey(rule.action)}<p class="sc-hint">{$_(safetyActionScopeKey(rule.action)!)}</p>{/if}
					{#if rule.action === 'ban'}<p class="sc-note is-warning">{$_('safety.ban_warning')}</p>{/if}
					{#if rule.action === 'flag'}<p class="sc-hint">{$_('safety.flag_hint')}</p>{/if}
				</article>
			{/each}
			{#if policy.rules.length === 0}<button type="button" class="no-rules" onclick={addRule}><strong>{$_('safety.empty_title')}</strong><span>{$_('safety.empty_desc')}</span></button>{/if}
		</div>
		<footer><button type="button" class="w-btn w-btn--primary" onclick={save} disabled={saving}>{saving ? $_('payment_access_panel.saving') : $_('safety.save_rules')}</button></footer>
	{/if}
</div>

<style>
	.safety-center {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 12px;
	}
	.safety-center > .sc-hero {
		padding-bottom: 8px;
	}
	code {
		color: var(--w-text);
		font: var(--w-t-mono);
	}
	.master,
	.toggle {
		display: flex;
		flex: none;
		align-items: center;
		gap: 8px;
		min-height: 32px;
		font: var(--w-t-label-sm);
		white-space: nowrap;
	}
	.toolbar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 8px 12px;
		margin-top: 20px;
	}
	.toolbar div {
		display: grid;
	}
	.toolbar strong {
		font: var(--w-t-label);
	}
	.toolbar span {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.rules {
		border-top: var(--w-bw) solid var(--w-line-strong);
	}
	.rules article {
		display: grid;
		gap: 12px;
		padding: 16px 0 20px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.rules article.disabled > :not(header) {
		opacity: 0.6;
	}
	.rules header {
		display: flex;
		align-items: center;
		gap: 12px;
	}
	.name {
		flex: 1;
		min-width: 0;
	}
	/* The rule read back in words: the line that has to be right. */
	.sentence {
		font: var(--w-t-subhead);
	}
	.grid {
		display: grid;
		grid-template-columns: 152px minmax(176px, 1fr) 184px 120px;
		gap: 12px;
	}
	.grid label,
	.reason {
		display: grid;
		gap: 4px;
		min-width: 0;
	}
	.grid label > span,
	.reason > span {
		color: var(--w-mute);
		font: var(--w-t-label-sm);
	}
	.options {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 12px 20px;
		font: var(--w-t-ui);
	}
	.reason {
		flex: 1 1 240px;
	}
	.no-rules {
		display: grid;
		gap: 4px;
		width: 100%;
		padding: 40px 0;
		border: 0;
		border-bottom: var(--w-bw) solid var(--w-line);
		background: transparent;
		color: var(--w-text);
		text-align: left;
		cursor: pointer;
	}
	.no-rules strong {
		font: var(--w-t-heading);
	}
	.no-rules span {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.no-rules:hover span {
		color: var(--w-accent);
	}
	footer {
		display: flex;
		justify-content: flex-end;
		padding-top: 8px;
	}
	@media (max-width: 1100px) {
		.grid {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	@media (max-width: 520px) {
		.grid {
			grid-template-columns: minmax(0, 1fr);
		}
		.rules header {
			flex-wrap: wrap;
		}
	}
</style>
