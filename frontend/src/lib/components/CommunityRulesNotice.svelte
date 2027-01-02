<script lang="ts">
	import { _ } from '$lib/i18n';
	let { autoOpen = true }: { autoOpen?: boolean } = $props();
	import { onMount } from 'svelte';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { socket, currentUser } from '$lib/socket';
	import { communityRulesAvailable, communityRulesOpen, communityRulesWait } from '$lib/communityRulesUi';
	import BaseModal from './BaseModal.svelte';
	import LoadLine from './ui/LoadLine.svelte';
	import Notice from './ui/Notice.svelte';
	import { renderReaderHtml } from './readerTabHelpers';

	type Rules = { text: string; revision: number; requireAckBeforePosting: boolean };
	let rules: Rules | null = $state(null);
	let acknowledgedRevision = $state(0);
	let loading = $state(false);
	let saving = $state(false);
	let error = $state('');
	let lastScope = $state('');
	let textSize = $state(16);
	const unread = $derived(Boolean(rules?.text?.trim()) && (rules?.revision ?? 0) > acknowledgedRevision);
	const renderedRules = $derived(rules?.text ? renderReaderHtml(rules.text, 'markdown') : '');

	async function refresh(server = $activeServerUrl): Promise<void> {
		const token = getAuthToken(server);
		if (!server || !token) { rules = null; communityRulesAvailable.set(false); return; }
		loading = true;
		try {
			const response = await fetch(`${server}/api/server-center/rules`, { headers: { Authorization: `Bearer ${token}` }, credentials: 'include' });
			if (!response.ok) throw new Error($_('community_rules.err_read', { values: { status: response.status } }));
			const data = await response.json();
			if (server !== $activeServerUrl || token !== getAuthToken(server)) return;
			rules = data.rules;
			acknowledgedRevision = data.acknowledgedRevision ?? 0;
			communityRulesAvailable.set(Boolean(rules?.text?.trim()));
			if (autoOpen && rules?.text?.trim() && rules.revision > acknowledgedRevision) communityRulesOpen.set(true);
			error = '';
		} catch (cause) {
			if (server === $activeServerUrl) error = cause instanceof Error ? cause.message : $_('community_rules.err_read_plain');
		} finally { loading = false; }
	}

	async function acknowledge(): Promise<void> {
		if (!rules || saving) return;
		const server = $activeServerUrl;
		const token = getAuthToken(server);
		if (!token) { error = $_('community_rules.sign_in_ack'); return; }
		saving = true; error = '';
		try {
			const response = await fetch(`${server}/api/server-center/rules/ack`, {
				method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
				credentials: 'include', body: JSON.stringify({ revision: rules.revision })
			});
			if (!response.ok) {
				const data = await response.json().catch(() => ({}));
				throw new Error(data.error || $_('community_rules.rules_changed'));
			}
			acknowledgedRevision = rules.revision;
			communityRulesOpen.set(false);
		} catch (cause) {
			const message = cause instanceof Error ? cause.message : $_('community_rules.err_ack');
			await refresh(server);
			error = message;
		} finally { saving = false; }
	}

	$effect(() => {
		const server = $activeServerUrl;
		const scope = `${server}:${$currentUser?.dbUserId ?? $currentUser?.id ?? 'guest'}`;
		if (scope !== lastScope) { lastScope = scope; rules = null; communityRulesAvailable.set(false); void refresh(server); }
	});
	$effect(() => {
		if ($communityRulesOpen) void refresh($activeServerUrl);
	});
	$effect(() => {
		const connection = $socket;
		if (!connection) return;
		const changed = () => void refresh($activeServerUrl);
		connection.on('community-rules-updated', changed);
		return () => connection.off('community-rules-updated', changed);
	});
	onMount(() => {
		const visible = () => { if (!document.hidden) void refresh(); };
		document.addEventListener('visibilitychange', visible);
		return () => document.removeEventListener('visibilitychange', visible);
	});
</script>

<BaseModal
	isOpen={$communityRulesOpen && !$communityRulesWait && Boolean(rules?.text?.trim() || loading || error)}
	onClose={() => communityRulesOpen.set(false)}
	size="lg"
	padded
	closeOnScrim={false}
	overlayZIndex={10015}
	title={$_('community_rules.title')}
	note={$_('community_rules.welcome')}
	closeLabel={$_('community_rules.close_aria')}
>
	<div class="rules">
		{#if loading && !rules}<LoadLine active label={$_('community_rules.loading')} />{/if}
		{#if rules?.text?.trim()}<article class="w-prose" style:zoom={textSize / 16}>{@html renderedRules}</article>{/if}
		{#if error}<Notice title={error} />{/if}
		<p class="after">{rules?.requireAckBeforePosting && unread ? $_('community_rules.look_around') : ''}{$_('community_rules.footer')}</p>
	</div>
	<div slot="footer" class="w-dialog__foot w-dialog__foot--rule">
		<div class="w-dialog__foot-start sizes">
		<button type="button" class="w-ibtn size" aria-label={$_('community_rules.smaller_aria')} title={$_('community_rules.smaller_aria')} disabled={textSize <= 14} onclick={() => (textSize = Math.max(14, textSize - 2))}>A−</button>
		<button type="button" class="w-ibtn size" aria-label={$_('community_rules.larger_aria')} title={$_('community_rules.larger_aria')} disabled={textSize >= 24} onclick={() => (textSize = Math.min(24, textSize + 2))}>A+</button>
		</div>
		{#if unread}<button type="button" class="w-btn w-btn--primary" onclick={acknowledge} disabled={saving} aria-busy={saving}>{saving ? $_('community_rules.saving') : $_('community_rules.read_ack')}</button>
		{:else}<button type="button" class="w-btn" onclick={() => communityRulesOpen.set(false)}>{$_('login.wizard.step_done')}</button>{/if}
	</div>
</BaseModal>

<style>
	.rules {
		display: grid;
		gap: 20px;
	}
	.after {
		margin: 0;
		padding-top: 12px;
		border-top: var(--w-bw) solid var(--w-line);
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.sizes {
		display: flex;
		gap: 4px;
	}
	.size {
		font: var(--w-t-label);
	}
</style>
