<script lang="ts">
	import { _ } from '$lib/i18n';
	/**
	 * Tailcat private-access admin panel.
	 * Design contract (docs/plans/2026-09-01-tailcat-private-access.md):
	 * - ON is an informed decision: a plain-language confirm states exactly
	 *   what opening the door means, then applies live (no restart, ever).
	 * - OFF is an instant kill-switch with zero ceremony.
	 * - Every change is audited (who/what/when) and one-step reversible.
	 */
	import { onMount } from 'svelte';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import { getAuthToken } from '$lib/authSession';
	import { activeServerUrl } from '$lib/serverUrl';
	import {
		getTailcatStatus,
		setTailcatPort,
		setTailcatKeyAccess,
		enableTailcat,
		disableTailcat,
		revokeTailcatKey,
		getTailcatAudit,
		type TailcatStatus,
		type TailcatAuditEntry
	} from '$lib/api/tailcat';
	import { TAILCAT_REASON_KEYS, tailcatKeyAccess } from './tailcatKeyAccess';

	let { canManageAdmin = false } = $props();

	let status: TailcatStatus | null = $state(null);
	let audit: TailcatAuditEntry[] = $state([]);
	let loading = $state(false);
	let busy = $state(false);
	let error = $state('');
	let notice = $state('');
	let confirmOpen = $state(false);
	let port = $state(0);
	let loadedServer: string | undefined;
	let requestEpoch = 0;

	async function refresh(): Promise<boolean> {
		const server = $activeServerUrl;
		const epoch = ++requestEpoch;
		const current = () => epoch === requestEpoch && server === $activeServerUrl;
		loading = true;
		error = '';
		try {
			const token = getAuthToken(server);
			const snapshot = await getTailcatStatus(token);
			if (!current()) return false;
			status = snapshot;
			port = snapshot.pipePort;
			const entries = (await getTailcatAudit(token, 20)).entries;
			if (!current()) return false;
			audit = entries;
			return true;
		} catch (e) {
			if (current()) error = e instanceof Error ? e.message : String(e);
			return false;
		} finally {
			if (current()) loading = false;
		}
	}

	async function change(
		action: (token: string | null) => Promise<unknown>,
		message: string,
		errorHint = ''
	): Promise<void> {
		const server = $activeServerUrl;
		const current = () => server === $activeServerUrl;
		busy = true;
		error = '';
		notice = '';
		try {
			await action(getAuthToken(server));
			if (!current()) return;
			confirmOpen = false;
			if (await refresh()) notice = message;
		} catch (e) {
			if (current()) error = `${e instanceof Error ? e.message : String(e)}${errorHint}`;
		} finally {
			if (current()) busy = false;
		}
	}

	function doEnable() {
		return change(enableTailcat, $_('tailcat.enabled_msg'));
	}

	function doDisable() {
		return change(disableTailcat, $_('tailcat.disabled_msg'));
	}

	function doRevoke(keyId: string) {
		return change(token => revokeTailcatKey(token, keyId), $_('tailcat.revoked_msg'));
	}

	function savePort() {
		return change(
			token => setTailcatPort(token, port),
			$_('tailcat.port_saved_msg'),
			$_('tailcat.port_saved_hint')
		);
	}

	function setAccess(id: string, allowed: boolean) {
		return change(
			token => setTailcatKeyAccess(token, id, allowed),
			allowed ? $_('tailcat.device_allowed') : $_('tailcat.device_blocked')
		);
	}

	function shortKey(key: string): string {
		return key.length > 24 ? `${key.slice(0, 12)}…${key.slice(-8)}` : key;
	}

    $effect(() => {
        if (loadedServer !== $activeServerUrl) {
            loadedServer = $activeServerUrl; requestEpoch++; status = null; audit = []; notice = ''; confirmOpen = false; busy = false;
            void refresh();
        }
    });
	onMount(() => () => { requestEpoch++; });
</script>

<section class="tailcat-panel" aria-labelledby="tailcat-panel-title" aria-busy={busy}>
	<h3 id="tailcat-panel-title">{$_('tailcat.title')}</h3>
	<p class="note">{$_('tailcat.intro')}</p>
	{#if loading && !status}<LoadLine active label={$_('common.loading')} />{/if}
	{#if error}<Notice title={error} ondismiss={() => (error = '')} />{/if}
	{#if notice}<Notice tone="info" title={notice} ondismiss={() => (notice = '')} />{/if}

	{#if status}
		<div class="w-srows">
			<div class="w-srow">
				<span class="w-srow__text">
					<span class="w-srow__label state">
						<span class="w-dot {status.running ? 'w-dot--ok' : status.enabled ? 'w-dot--warn' : 'w-dot--off'}"></span>
						{#if status.running}{$_('tailcat.running')}{status.lastError ? $_('tailcat.last_error', { values: { error: status.lastError } }) : ''}
						{:else if status.enabled}{$_('tailcat.enabled_not_running')}{status.lastError ? $_('tailcat.last_error', { values: { error: status.lastError } }) : ''}
						{:else}{$_('audio_settings.off')}{/if}
					</span>
					<span class="w-srow__hint">{status.binaryVersion ? `tailcat ${status.binaryVersion}` : $_('tailcat.binary_missing', { values: { path: status.binaryPath } })}</span>
				</span>
				{#if canManageAdmin}
					<span class="acts">
						<button type="button" class="w-btn w-btn--quiet" disabled={busy || loading} onclick={refresh}>{$_('yt.refresh')}</button>
						{#if status.enabled}<button type="button" class="w-btn w-btn--danger" disabled={busy} onclick={doDisable}>{$_('tailcat.turn_off')}</button>
						{:else}<button type="button" class="w-btn" disabled={busy} onclick={() => (confirmOpen = true)}>{$_('tailcat.turn_on')}</button>{/if}
					</span>
				{/if}
			</div>
			<div class="w-srow">
				<span class="w-srow__text">
					<span class="w-srow__label">{$_('tailcat.service_title')}</span>
					<span class="w-srow__hint">{$_('tailcat.pipe_label')} <code>{status.pipePort}</code> → {$_('tailcat.wabi_on')} <code>127.0.0.1:{status.serverPort}</code>. {$_('tailcat.service_desc')}</span>
				</span>
			</div>
			{#if canManageAdmin}
				<div class="w-srow">
					<label class="w-srow__text" for="tailcat-pipe-port">
						<span class="w-srow__label" id="tailcat-port-label">{$_('tailcat.port_label')}</span>
						<span class="w-srow__hint" id="tailcat-port-hint">{$_('tailcat.port_desc')}</span>
					</label>
					<span class="acts">
						<input id="tailcat-pipe-port" aria-labelledby="tailcat-port-label" aria-describedby="tailcat-port-hint" class="w-field w-mono port" type="number" min="1024" max="65535" bind:value={port} disabled={busy} />
						<button type="button" class="w-btn" disabled={busy || port === status.pipePort || port < 1024 || port > 65535 || port === status.serverPort} onclick={savePort}>{$_('tailcat.save_port')}</button>
					</span>
				</div>
			{/if}
		</div>

		{#if status.enabled && status.address}
			<div class="code"><span class="w-label">{$_('tailcat.code_label')}</span><code>{status.address}</code></div>
		{/if}

		{#if status.keysUnreadable}
			<Notice title={$_('tailcat.keys_unreadable')} />
		{:else if status.keys.length > 0}
			<div>
				<h4>{$_('tailcat.member_keys', { values: { count: status.keys.length } })}</h4>
				<p class="note">{$_('tailcat.keys_desc')}</p>
				<table>
						<thead><tr><th>{$_('upop.role_member')}</th><th>{$_('tailcat.th_key')}</th><th>{$_('map.label')}</th><th>{$_('tailcat.th_added')}</th><th>{$_('tailcat.th_access')}</th>{#if canManageAdmin}<th></th>{/if}</tr></thead>
						<tbody>
							{#each status.keys as key (key.id)}
								{@const access = tailcatKeyAccess(key)}
								<tr>
									<td data-label={$_('upop.role_member')}>{key.userId}</td>
									<td data-label={$_('tailcat.th_key')}><code title={key.publicKey}>{shortKey(key.publicKey)}</code></td>
									<td data-label={$_('map.label')}>{key.label ?? '—'}</td>
									<td data-label={$_('tailcat.th_added')}>{new Date(key.createdAt).toLocaleString()}</td>
									<td data-label={$_('tailcat.th_access')} class="access">
										<span class="state"><span class="w-dot {access.state === 'allowed' ? 'w-dot--ok' : access.state === 'unknown' ? 'w-dot--off' : 'w-dot--danger'}"></span>{access.state === 'blocked' ? $_('tailcat.blocked') : access.state === 'allowed' ? $_('tailcat.allowed') : access.state === 'unknown' ? $_('tailcat.access_unknown') : $_('tailcat.not_accepted')}</span>
										{#if access.reason}<p>{$_(TAILCAT_REASON_KEYS[access.reason])}</p>
										{:else if access.state === 'unknown'}<p>{$_('tailcat.owner_check_failed')}</p>{/if}
									</td>
									{#if canManageAdmin}
										<td class="acts">
											<button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={() => setAccess(key.id, key.allowed === false)}>{key.allowed === false ? $_('tailcat.allow') : $_('tailcat.block')}</button>
											<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={busy} onclick={() => doRevoke(key.id)}>{$_('tailcat.forget_key')}</button>
										</td>
									{/if}
								</tr>
							{/each}
						</tbody>
				</table>
			</div>
		{:else if status.enabled}<p class="note">{$_('tailcat.no_keys')}</p>{/if}

		{#if audit.length > 0}
			<div>
				<h4>{$_('tailcat.recent_changes')}</h4>
				<ul class="audit">
					{#each audit as entry}
						<li><time class="w-mono">{new Date(entry.ts).toLocaleString()}</time><strong>{entry.action}</strong><span>{$_('tailcat.by_member', { values: { actor: entry.actor } })}</span></li>
					{/each}
				</ul>
			</div>
		{/if}
	{/if}
</section>

<BaseModal isOpen={confirmOpen} onClose={() => (confirmOpen = false)} size="md" padded title={$_('tailcat.enable_heading')} closeLabel={$_('common.close')}>
	<ul class="means">
		<li>{$_('tailcat.enable_1')}</li>
		<li>{$_('tailcat.enable_2')}</li>
		<li>{$_('tailcat.enable_3')}</li>
	</ul>
	<div slot="footer" class="w-dialog__foot">
		<button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={() => (confirmOpen = false)}>{$_('common.cancel')}</button>
		<button type="button" class="w-btn w-btn--primary" disabled={busy} aria-busy={busy} onclick={doEnable}>{$_('tailcat.yes_enable')}</button>
	</div>
</BaseModal>

<style>
	.tailcat-panel {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 16px;
		padding: 20px 0;
		border-top: var(--w-bw) solid var(--w-line-strong);
	}
	:is(h3, h4, p, ul) {
		margin: 0;
	}
	h4 {
		margin-bottom: 4px;
		font: var(--w-t-label);
	}
	.note {
		max-width: 68ch;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	code {
		font: var(--w-t-mono);
	}
	.state,
	.acts {
		display: inline-flex;
		align-items: center;
		gap: 8px;
	}
	.port {
		width: 104px;
	}
	/* On a phone the controls go under their words: the field and a long button do not fit beside them. */
	@media (max-width: 640px) {
		.w-srow:has(.acts) {
			grid-template-columns: minmax(0, 1fr);
			row-gap: 10px;
		}
		.acts {
			flex-wrap: wrap;
		}
	}
	.code {
		display: grid;
		gap: 6px;
	}
	.code code {
		padding: 10px 12px;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-md);
		background: var(--w-sink);
		color: var(--w-text);
		word-break: break-all;
		user-select: all;
	}
	table {
		width: 100%;
		margin-top: 8px;
		border-collapse: collapse;
		font: var(--w-t-small);
	}
	th,
	td {
		padding: 8px 12px 8px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
		text-align: start;
		white-space: nowrap;
	}
	th {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	td.acts {
		display: table-cell;
		text-align: end;
	}
	td.access {
		white-space: normal;
	}
	.access p {
		max-width: 26rem;
		margin-top: 2px;
		color: var(--w-mute);
	}
	/* The key list as blocks where six columns do not fit. */
	@media (max-width: 900px) {
		thead {
			display: none;
		}
		table,
		tbody,
		tr,
		td,
		td.acts {
			display: block;
		}
		tr {
			padding: 8px 0;
			border-bottom: var(--w-bw) solid var(--w-line);
		}
		td {
			padding: 3px 0;
			border: 0;
			text-align: start;
			white-space: normal;
			overflow-wrap: anywhere;
		}
		td[data-label]::before {
			content: attr(data-label) ': ';
			color: var(--w-mute);
		}
	}
	.audit,
	.means {
		display: grid;
		gap: 6px;
		padding: 0;
		list-style: none;
		font: var(--w-t-small);
	}
	.audit li {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 2px 12px;
	}
	.audit :is(time, span) {
		color: var(--w-mute);
	}
	.means {
		gap: 10px;
		padding-left: 18px;
		color: var(--w-text);
		font: var(--w-t-ui);
		list-style: disc;
	}
	.means li::marker {
		color: var(--w-faint);
	}
</style>
