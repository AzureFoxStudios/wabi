<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import Switch from '$lib/components/ui/Switch.svelte';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import type {
		ServerPrivacyPolicy,
		ServerDefaultRetention,
		ServerAnalyticsMode,
		ServerExternalProcessingMode
	} from '../../../../../shared/adminPolicyContracts';

	let policy: ServerPrivacyPolicy = $state({
		defaultRetention: '24h',
		privateContentAutomation: false,
		analyticsMode: 'off',
		externalProcessing: 'none',
		reportEvidencePreservation: 'explicit_report',
		reportEvidenceDays: null
	});
	let published: ServerPrivacyPolicy | null = $state(null);
	let loading = $state(true);
	let saving = $state(false);
	let error = $state('');
	let saved = $state('');

	const retention: Array<{ value: ServerDefaultRetention; label: string; detail: string }> = [
		{ value: 'live', label: $_('pc.ret_live_label'), detail: $_('pc.ret_live_detail') },
		{ value: '1h', label: $_('pc.ret_1h_label'), detail: $_('pc.ret_1h_detail') },
		{ value: '24h', label: $_('pc.ret_24h_label'), detail: $_('pc.ret_24h_detail') },
		{ value: '7d', label: $_('pc.ret_7d_label'), detail: $_('pc.ret_7d_detail') },
		{ value: '30d', label: $_('pc.ret_30d_label'), detail: $_('pc.ret_30d_detail') },
		{ value: 'forever', label: $_('pc.ret_forever_label'), detail: $_('pc.ret_forever_detail') }
	];

	function token() { return getAuthToken($activeServerUrl); }
	async function request(init: RequestInit = {}) {
		const auth = token();
		if (!auth) throw new Error($_('pc.sign_in'));
		const response = await fetch(`${$activeServerUrl}/api/server-center/privacy`, {
			...init,
			credentials: 'include',
			headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) }
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(data.error || $_('pc.request_failed', { values: { status: response.status } }));
		return data;
	}

	async function load() {
		loading = true; error = ''; saved = '';
		try {
			const data = await request();
			policy = data.policy;
			published = structuredClone(data.policy);
		} catch (cause) {
			error = cause instanceof Error ? cause.message : $_('pc.load_failed');
		} finally { loading = false; }
	}

	async function save() {
		if (saving) return;
		saving = true; error = ''; saved = '';
		try {
			const data = await request({ method: 'PUT', body: JSON.stringify(policy) });
			policy = data.policy;
			published = structuredClone(data.policy);
			saved = $_('pc.saved');
		} catch (cause) {
			error = cause instanceof Error ? cause.message : $_('pc.save_failed');
		} finally { saving = false; }
	}

	function setRetention(value: ServerDefaultRetention) { policy.defaultRetention = value; saved = ''; }
	function setAnalytics(value: ServerAnalyticsMode) { policy.analyticsMode = value; saved = ''; }
	function setExternal(value: ServerExternalProcessingMode) { policy.externalProcessing = value; saved = ''; }
	const dirty = $derived(published ? JSON.stringify(policy) !== JSON.stringify(published) : false);

	onMount(() => { void load(); });
</script>

<div class="privacy-center">
	<section class="sc-hero">
		<div>
			<h2>{$_('pc.hero_title')}</h2>
			<p>{$_('pc.hero_1')}</p>
			<p>{$_('pc.hero_2')}</p>
		</div>
		<div class="sc-note truth"><strong>{$_('pc.truth_title')}</strong><span>{$_('pc.truth_line')}</span></div>
	</section>

	{#if error}<div class="sc-error" role="alert">{error}</div>{/if}
	{#if saved}<div class="sc-note" role="status">{saved}</div>{/if}

	{#if loading}
		<section class="sc-panel"><p>{$_('pc.loading')}</p></section>
	{:else}
		<section class="sc-panel">
			<header><div><span class="step">1</span><div><h3>{$_('pc.step1_title')}</h3><p>{$_('pc.step1_text')}</p></div></div></header>
			<div class="options options--three">
				{#each retention as option}
					<button type="button" class="option" class:selected={policy.defaultRetention === option.value} onclick={() => setRetention(option.value)}>
						<strong>{option.label}</strong><span>{option.detail}</span>
					</button>
				{/each}
			</div>
			<p class="sc-hint"><strong>{$_('pc.retention_strong')}</strong> {$_('pc.retention_rest')}</p>
		</section>

		<section class="sc-panel">
			<header><div><span class="step">2</span><div><h3>{$_('pc.step2_title')}</h3><p>{$_('pc.step2_text')}</p></div></div></header>
			<div class="choice-row">
				<div><strong>{$_('pc.reports_only')}</strong><span>{$_('pc.reports_only_text')}</span></div>
				<Switch bind:checked={policy.privateContentAutomation} label={$_('pc.reports_only')} onchange={() => (saved = '')} />
			</div>
			{#if policy.privateContentAutomation}
				<div class="sc-note is-warning"><strong>{$_('pc.automation_on')}</strong><span>{$_('pc.automation_text')}</span></div>
			{:else}
				<div class="sc-note"><strong>{$_('pc.spaces_reports')}</strong><span>{$_('pc.spaces_text')}</span></div>
			{/if}
		</section>

		<section class="sc-panel">
			<header><div><span class="step">3</span><div><h3>{$_('pc.step3_title')}</h3><p>{$_('pc.step3_text')}</p></div></div></header>
			<div class="policy-line"><strong>{$_('pc.evidence_pres')}</strong><span>{$_('pc.explicit_only')}</span></div>
			<label class="policy-line"><strong>{$_('pc.snapshots')}</strong><select class="w-field" bind:value={policy.reportEvidenceDays} onchange={() => saved = ''}><option value={null}>{$_('pc.keep_until')}</option><option value={1}>{$_('pc.remove_1d')}</option><option value={7}>{$_('pc.remove_7d')}</option><option value={30}>{$_('pc.remove_30d')}</option><option value={90}>{$_('pc.remove_90d')}</option></select></label>
			<p class="sc-hint">{$_('pc.report_note')}</p>
		</section>

		<section class="sc-panel">
			<header><div><span class="step">4</span><div><h3>{$_('pc.step4_title')}</h3><p>{$_('pc.step4_text')}</p></div></div></header>
			<div class="options">
				<button type="button" class="option" class:selected={policy.analyticsMode === 'off'} onclick={() => setAnalytics('off')}><strong>{$_('pc.off')}</strong><span>{$_('pc.off_text')}</span></button>
				<button type="button" class="option" class:selected={policy.analyticsMode === 'local_aggregate'} onclick={() => setAnalytics('local_aggregate')}><strong>{$_('pc.local_aggregate')}</strong><span>{$_('pc.local_aggregate_text')}</span></button>
			</div>
			<p class="sc-hint">{$_('pc.analytics_caveat')}</p>
		</section>

		<section class="sc-panel">
			<header><div><span class="step">5</span><div><h3>{$_('pc.step5_title')}</h3><p>{$_('pc.step5_text')}</p></div></div></header>
			<div class="options">
				<button type="button" class="option" class:selected={policy.externalProcessing === 'none'} onclick={() => setExternal('none')}><strong>{$_('pc.none_policy')}</strong><span>{$_('pc.none_policy_text')}</span></button>
				<button type="button" class="option" class:selected={policy.externalProcessing === 'declared_integrations'} onclick={() => setExternal('declared_integrations')}><strong>{$_('pc.declared')}</strong><span>{$_('pc.declared_text')}</span></button>
			</div>
			<p class="sc-hint">{$_('pc.external_caveat')}</p>
		</section>

		<section class="principles">
			<div><strong>{$_('pc.never_means')}</strong><span>{$_('pc.never_means_text')}</span></div>
			<div><strong>{$_('pc.encrypted_msgs')}</strong><span>{$_('pc.encrypted_text')}</span></div>
			<div><strong>{$_('pc.no_downgrade')}</strong><span>{$_('pc.no_downgrade_text')}</span></div>
		</section>

		<footer>
			<span>{dirty ? $_('pc.unsaved') : $_('pc.matches')}</span>
			<button type="button" class="w-btn w-btn--primary" onclick={save} disabled={saving || !dirty}>{saving ? $_('pc.saving') : $_('pc.save')}</button>
		</footer>
	{/if}
</div>

<style>
	.privacy-center {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
	}
	.sc-hero p + p {
		margin-top: 8px;
	}
	.truth {
		flex: 0 0 240px;
		align-self: center;
	}
	header > div {
		display: flex;
		align-items: baseline;
		gap: 12px;
	}
	header p {
		max-width: 68ch;
		margin: 4px 0 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.step {
		flex: none;
		width: 16px;
		color: var(--w-faint);
		font: var(--w-t-mono);
	}
	.sc-panel > :not(header) {
		margin-left: 28px;
	}
	/* One of several: the chosen one takes the raised plane, as a selected row does. */
	.options {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 8px;
	}
	.options--three {
		grid-template-columns: repeat(3, minmax(0, 1fr));
	}
	.option {
		display: grid;
		align-content: start;
		gap: 4px;
		padding: 12px 16px;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--w-text);
		text-align: left;
		cursor: pointer;
		transition: background-color var(--w-dur-1) var(--w-ease), border-color var(--w-dur-1) var(--w-ease);
	}
	.option:hover {
		border-color: var(--w-line-strong);
	}
	.option.selected {
		border-color: var(--w-sig);
		background: var(--w-raise);
	}
	.option strong {
		font: var(--w-t-label);
	}
	.option span {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.choice-row,
	.policy-line {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px 24px;
		min-height: 44px;
	}
	.choice-row > div {
		display: grid;
		gap: 2px;
	}
	:is(.choice-row, .policy-line) strong {
		font: var(--w-t-label);
	}
	:is(.choice-row, .policy-line) span {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.policy-line {
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.policy-line select {
		flex: 0 1 280px;
		min-width: 0;
	}
	.principles {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 12px 32px;
		padding: 24px 0;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.principles > div {
		display: grid;
		align-content: start;
		gap: 4px;
	}
	.principles strong {
		font: var(--w-t-label);
	}
	.principles span,
	footer span {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	/* Saving stays in reach while the five steps scroll. */
	footer {
		position: sticky;
		z-index: 1;
		bottom: -48px;
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 16px;
		padding: 12px 0;
		border-top: var(--w-bw) solid var(--w-line);
		background: var(--w-bg);
	}
	@media (max-width: 860px) {
		.options--three {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
		.truth {
			flex: none;
			align-self: stretch;
		}
		.sc-hero {
			flex-direction: column;
		}
	}
	@media (max-width: 560px) {
		.options,
		.principles {
			grid-template-columns: minmax(0, 1fr);
		}
		.sc-panel > :not(header) {
			margin-left: 0;
		}
		.policy-line {
			flex-wrap: wrap;
		}
	}
</style>
