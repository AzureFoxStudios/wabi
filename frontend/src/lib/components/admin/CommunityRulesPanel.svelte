<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { opensWhen } from '$lib/actions/opensWhen';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';

	/** The owner's first-time set-up shows this editor open and asks what is not published yet. */
	let { startOpen = false, ondirtychange, onsaved }: { startOpen?: boolean; ondirtychange?: (dirty: boolean) => void; onsaved?: () => void } = $props();
	type Rules = { text: string; revision: number; requireAckBeforePosting: boolean };
	let published: Rules | null = $state(null);
	let text = $state('');
	let requireAckBeforePosting = $state(false);
	let materialChange = $state(true);
	let loading = $state(true);
	let saving = $state(false);
	let error = $state('');
	let saved = $state('');

	const dirty = $derived(published !== null && (text !== published.text || requireAckBeforePosting !== published.requireAckBeforePosting));
	$effect(() => { ondirtychange?.(dirty); });

	async function request(init: RequestInit = {}) {
		const auth = getAuthToken($activeServerUrl);
		if (!auth) throw new Error($_('crp.sign_in'));
		const response = await fetch(`${$activeServerUrl}/api/server-center/rules`, {
			...init, credentials: 'include',
			headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) }
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(data.error || $_('crp.request_failed', { values: { status: response.status } }));
		return data;
	}
	async function refresh() {
		loading = true; error = '';
		try {
			const data = await request();
			published = data.rules;
			text = data.rules.text;
			requireAckBeforePosting = data.rules.requireAckBeforePosting;
		} catch (cause) { error = cause instanceof Error ? cause.message : $_('crp.load_failed'); }
		finally { loading = false; }
	}
	async function save() {
		saving = true; error = ''; saved = '';
		try {
			const data = await request({ method: 'PUT', body: JSON.stringify({ text, requireAckBeforePosting, materialChange }) });
			published = data.rules;
			text = data.rules.text;
			requireAckBeforePosting = data.rules.requireAckBeforePosting;
			saved = $_('crp.published', { values: { revision: data.rules.revision } });
			onsaved?.();
		} catch (cause) { error = cause instanceof Error ? cause.message : $_('crp.publish_failed'); }
		finally { saving = false; }
	}
	onMount(() => { void refresh(); });
</script>

<details class="sc-panel rules-editor" use:opensWhen={startOpen}>
	<summary><strong>{$_('crp.title')}</strong><span>{$_('crp.summary_hint')}</span></summary>
	{#if error}<p class="sc-error" role="alert">{error}</p>{/if}
	{#if loading}<p>{$_('crp.loading')}</p>{:else if published === null}<div class="actions"><button type="button" class="w-btn w-btn--sm" onclick={refresh}>{$_('common.retry')}</button></div>{:else}
		<label class="text">{$_('crp.rules_text')}<textarea class="w-field" bind:value={text} rows="9" maxlength="12000" placeholder={$_('crp.rules_ph')}></textarea></label>
		<p class="sc-hint">{$_('crp.hint')}</p>
		<label class="check"><input type="checkbox" bind:checked={requireAckBeforePosting} /> {$_('crp.ack')}</label>
		<label class="check"><input type="checkbox" bind:checked={materialChange} /> {$_('crp.material')}</label>
		<div class="actions"><span>{$_('crp.published_rev', { values: { revision: published?.revision ?? 0 } })}</span><button type="button" class="w-btn" onclick={save} disabled={saving || (!text.trim() && requireAckBeforePosting)}>{saving ? $_('crp.publishing') : $_('crp.publish')}</button></div>
		{#if saved}<p class="sc-note" role="status">{saved}</p>{/if}
	{/if}
</details>

<style>
	summary { display: grid; gap: 2px; cursor: pointer; }
	summary strong { color: var(--w-text); font: var(--w-t-subhead); }
	summary span { color: var(--w-mute); font: var(--w-t-small); }
	.text {
		display: grid;
		gap: 4px;
		margin-top: 16px;
		color: var(--w-mute);
		font: var(--w-t-label-sm);
	}
	textarea {
		width: 100%;
		height: auto;
		padding-block: 10px;
		resize: vertical;
	}
	.sc-hint {
		margin: 8px 0 12px;
	}
	.check {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 32px;
		font: var(--w-t-ui);
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 8px 12px;
		margin-top: 12px;
	}
	.actions span {
		color: var(--w-faint);
		font: var(--w-t-mono);
	}
</style>
