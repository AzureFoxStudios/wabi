<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onDestroy } from 'svelte';
	import BaseModal from '../BaseModal.svelte';
	import Icon from '../ui/Icon.svelte';
	import LoadLine from '../ui/LoadLine.svelte';
	import Segmented from '../ui/Segmented.svelte';
	import { getServerUrl } from '$lib/serverUrl';
	import { closedToOthers } from '$lib/tunnelDoor';
	import { getAuthToken } from '$lib/authSession';
	import {
		parseLoreChannelId,
		mintLoreConnectToken,
		listLoreConnectTokens,
		revokeLoreConnectToken,
		type LoreConnectTokenInfo
	} from '$lib/api/lore';

	/** W6b: External-tool Connect — server-minted tokens + wabi-sync quick start. */
	let { channelKey, repoName, mayMakeKey = true, onclose }: {
		/** Keys made before can always be taken back. */
		mayMakeKey?: boolean;
		channelKey: string;
		repoId: number | null;
		repoName: string | null;
		onclose: () => void;
	} = $props();

	let serverUrl = $state(getServerUrl());
	/** wabi-sync is a program of its own, which the private tunnel turns away unless it is allowed in. */
	let turnedAway = $derived(closedToOthers(serverUrl));
	let channelId = $derived(parseLoreChannelId(channelKey));
	let repoIdText = $derived(channelId != null ? `ch_${channelId.toString(16)}` : '');
	let token = $state('');
	let mintedTokenId = $state('');
	let tokenScopes = $state<'read' | 'write'>('write');
	let tokenJustMinted = $state(false);
	let minting = $state(false);
	let mintError = $state<string | null>(null);
	let tokens = $state<LoreConnectTokenInfo[]>([]);
	let listLoading = $state(false);
	let listError = $state<string | null>(null);
	let revokeError = $state<string | null>(null);
	let revokeNotice = $state('');
	let revoking = $state('');
	let copied = $state('');
	let showToken = $state(false);
	let copyTimer: ReturnType<typeof setTimeout> | undefined;
	type RequestOwner = { channel: number; active: boolean; listSequence: number };
	let requestOwner: RequestOwner | null = null;

	$effect(() => {
		const id = channelId;
		token = ''; mintedTokenId = ''; tokenJustMinted = false; showToken = false;
		tokens = []; listError = null; mintError = null; revokeError = null; revokeNotice = '';
		minting = false; revoking = ''; copied = ''; listLoading = false;
		const owner = id == null ? null : { channel: id, active: true, listSequence: 0 };
		requestOwner = owner;
		if (owner) void refreshTokens(owner);
		else listError = $_('lpanel.err_open_channel');
		return () => {
			if (owner) owner.active = false;
			requestOwner = null;
			clearTimeout(copyTimer);
		};
	});

	async function refreshTokens(owner = requestOwner) {
		if (!owner?.active) return;
		const sequence = ++owner.listSequence;
		const t = getAuthToken();
		listError = null;
		if (!t) { listError = $_('lpanel.err_sign_in_list'); return; }
		listLoading = true;
		try {
			const result = await listLoreConnectTokens(t, owner.channel);
			if (owner.active && sequence === owner.listSequence) tokens = result;
		} catch (error) {
			if (owner.active && sequence === owner.listSequence) {
				listError = error instanceof Error ? error.message : $_('lpanel.err_load');
			}
		} finally {
			if (owner.active && sequence === owner.listSequence) listLoading = false;
		}
	}

	async function mintToken() {
		const owner = requestOwner;
		if (minting || revoking) return;
		const t = getAuthToken();
		if (!t || !owner?.active) {
			mintError = $_('lpanel.err_sign_in_open');
			return;
		}
		minting = true;
		mintError = null;
		try {
			const result = await mintLoreConnectToken(t, owner.channel, tokenScopes);
			if (!owner.active) return;
			token = result.token;
			mintedTokenId = result.tokenHash ?? result.tokenHashPrefix;
			tokenJustMinted = true;
			showToken = true;
			void refreshTokens(owner);
		} catch (e) {
			if (owner.active) mintError = e instanceof Error ? e.message : $_('lpanel.err_mint');
		} finally {
			if (owner.active) minting = false;
		}
	}

	function tokenId(t: LoreConnectTokenInfo) { return t.tokenHash ?? t.tokenHashPrefix; }

	async function revokeToken(id: string) {
		const owner = requestOwner;
		if (revoking || minting) return;
		const t = getAuthToken();
		revokeError = null; revokeNotice = '';
		if (!t || !owner?.active) { revokeError = $_('lpanel.err_sign_in_revoke'); return; }
		revoking = id;
		// Invalidate older list requests so a late response cannot resurrect
		// the revoked row while the authoritative refresh is still pending.
		++owner.listSequence;
		listLoading = false;
		try {
			await revokeLoreConnectToken(t, owner.channel, id);
			if (!owner.active) return;
			tokens = tokens.filter(t => tokenId(t) !== id);
			if (mintedTokenId === id) { token = ''; mintedTokenId = ''; tokenJustMinted = false; showToken = false; }
			revokeNotice = $_('lpanel.revoke_done');
			void refreshTokens(owner);
		} catch (error) {
			if (owner.active) revokeError = error instanceof Error ? error.message : $_('lpanel.err_revoke');
		} finally {
			if (owner.active) revoking = '';
		}
	}

	/** wabi-sync commands tailored to this channel + server. */
	function shellArg(value: string) { return `'${value.replaceAll("'", "'\\''")}'`; }
	let syncCommands = $derived.by(() => {
		const id = channelId != null ? `ch_${channelId.toString(16)}` : 'ch_…';
		return [
			{ label: $_('lpanel.step_1'), code: `wabi-sync login ${shellArg(serverUrl)}` },
			{ label: $_('lpanel.step_2'), code: `wabi-sync link ${id} ~/code/${shellArg(repoName || 'my-project')}` },
			{ label: $_('lpanel.step_3'), code: `wabi-sync watch` }
		];
	});

	async function copyText(text: string, label: string): Promise<void> {
		const owner = requestOwner;
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			// Fallback for non-secure contexts.
			if (!owner?.active) return;
			const ta = document.createElement('textarea');
			ta.value = text;
			ta.style.position = 'fixed';
			ta.style.opacity = '0';
			document.body.appendChild(ta);
			ta.select();
			const success = document.execCommand('copy');
			ta.remove();
			if (!success) return;
		}
		if (!owner?.active) return;
		copied = label;
		clearTimeout(copyTimer);
		copyTimer = setTimeout(() => { copied = ''; }, 1500);
	}

	onDestroy(() => clearTimeout(copyTimer));
</script>

{#snippet copy(text: string, label: string, name: string)}
	<button type="button" class="w-ibtn w-ibtn--sm" disabled={!text} aria-label={`${$_('lore_viewer.copy')}: ${name}`} title={copied === label ? $_('lpanel.copied') : $_('lore_viewer.copy')} onclick={() => copyText(text, label)}><Icon name={copied === label ? 'check' : 'copy'} size={16} /></button>
{/snippet}

<BaseModal isOpen title={$_('lore_project.command_connections')} size="md" padded onClose={onclose} closeLabel={$_('lpanel.close_aria')}>
	<div class="lore-connect-body">
		<section>
			<h3>{$_('lpanel.token_label')}</h3>
			{#if mayMakeKey}
			<div class="line">
				<Segmented label={$_('lpanel.scope_aria')} options={[{ value: 'write', label: $_('lpanel.scope_rw') }, { value: 'read', label: $_('lpanel.scope_ro') }]} value={tokenScopes} disabled={minting} onchange={(value) => tokenScopes = value as 'read' | 'write'} />
				<button type="button" class="w-btn w-btn--primary" onclick={mintToken} disabled={minting || !!revoking || channelId == null}>{minting ? $_('lpanel.minting') : $_('lpanel.mint')}</button>
			</div>
			<div class="value" class:value--none={!token}>
				<input id="lore-connect-token" aria-label={$_('lpanel.token_label')} type={showToken ? 'text' : 'password'} value={token} placeholder={$_('lpanel.token_ph')} readonly />
				<button type="button" class="w-ibtn w-ibtn--sm" disabled={!token} aria-pressed={showToken} aria-label={$_(showToken ? 'lpanel.hide_token' : 'lpanel.show_token')} title={$_(showToken ? 'lpanel.hide_token' : 'lpanel.show_token')} onclick={() => (showToken = !showToken)}><Icon name={showToken ? 'eyeOff' : 'eye'} size={16} /></button>
				{@render copy(token, 'token', $_('lpanel.token_label'))}
			</div>
			<p>{$_('lpanel.hint_tokens')}{#if tokenJustMinted}{' '}<strong>{$_('lpanel.hint_copy_now')}</strong>{/if}{' '}{$_('lpanel.hint_scopes')}</p>
			{:else}<p>{$_('lpanel.no_right')}</p>{/if}
			{#if mintError}<p role="alert" class="bad">{mintError}</p>{/if}
		</section>

		<section>
			<h3>{$_('lpanel.tokens_heading', { values: { count: tokens.length } })}</h3>
			<LoadLine active={listLoading} label={$_('lpanel.loading')} />
			{#if listLoading}<p role="status">{$_('lpanel.loading')}</p>{/if}
			{#if listError}
				<p role="alert" class="bad">{listError}</p>
				<button type="button" class="w-btn w-btn--sm" disabled={listLoading || !!revoking || minting || channelId == null} onclick={() => refreshTokens()}>{$_('lpanel.retry')}</button>
			{:else if !listLoading && tokens.length === 0}<p>{$_('lpanel.none')}</p>{/if}
			{#if revokeError}<p role="alert" class="bad">{revokeError}</p>{/if}
			{#if revokeNotice}<p role="status">{revokeNotice}</p>{/if}
			{#each tokens as t (tokenId(t))}
				<div class="lore-connect-token-row">
					<code>{t.tokenHashPrefix}…</code>
					<span>{t.scopes === 'read' ? $_('lpanel.scope_ro') : t.scopes === 'write' ? $_('lpanel.scope_rw') : t.scopes}{' · '}{$_('lpanel.user_id', { values: { id: t.userId } })}</span>
					<button type="button" class="w-btn w-btn--sm w-btn--danger" disabled={!!revoking || minting} aria-label={$_('lpanel.revoke_aria', { values: { id: t.tokenHashPrefix } })} onclick={() => revokeToken(tokenId(t))}>{revoking === tokenId(t) ? $_('lpanel.revoking') : $_('storage_center.revoke')}</button>
				</div>
			{/each}
		</section>

		<section>
			<h3>{$_('lpanel.sync_title')}</h3>
			<p><code>wabi-sync</code> {$_('lpanel.sync_desc_1')} {$_('lpanel.sync_desc_2')}</p>
			{#if turnedAway}<p class="turned-away" role="status">{$_('lpanel.tunnel_closed')}</p>{/if}
			<ol>
				{#each syncCommands as cmd (cmd.label)}
					<li><span>{cmd.label}</span><div class="value"><code class="lore-connect-cmd-code">{cmd.code}</code>{@render copy(cmd.code, cmd.label, cmd.label)}</div></li>
				{/each}
			</ol>
			<div class="facts">
				<label for="lore-connect-server">{$_('lpanel.server_url')}</label>
				<div class="value"><input id="lore-connect-server" type="url" placeholder="https://example.com" bind:value={serverUrl} />{@render copy(serverUrl, 'server', $_('lpanel.server_url'))}</div>
				<label for="lore-connect-repo">{$_('server_policy.channel_id')}</label>
				<div class="value"><input id="lore-connect-repo" type="text" placeholder={repoName ? $_('lpanel.repo_prefix', { values: { name: repoName } }) : $_('lpanel.repo_id_ph')} value={repoIdText} readonly />{@render copy(repoIdText, 'repo', $_('server_policy.channel_id'))}</div>
			</div>
		</section>
	</div>
</BaseModal>

<style>
	.lore-connect-body { display: grid; grid-template-columns: minmax(0, 1fr); padding-bottom: 12px; }
	section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; justify-items: start; padding: 20px 0; }
	section + section { border-top: var(--w-bw) solid var(--w-line); }
	section:first-child { padding-top: 4px; }
	section > :is(.value, ol, .facts, .lore-connect-token-row) { box-sizing: border-box; width: 100%; }
	h3 { margin: 0; font: var(--w-t-subhead); }
	p { max-width: 64ch; margin: 0; color: var(--w-mute); font: var(--w-t-small); text-wrap: pretty; }
	p strong { color: var(--w-text); font-weight: 600; }
	.bad { color: var(--w-danger); }
	.turned-away { color: var(--w-text); }
	p code { color: var(--w-text); font: var(--w-t-mono); }
	.line { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
	/* A value to copy: one sunk line with its buttons inside it. */
	.value { display: flex; align-items: center; gap: 2px; min-width: 0; min-height: 40px; padding: 0 4px 0 12px; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-md); background: var(--w-sink); }
	.value:focus-within { border-color: var(--w-line-strong); }
	.value input { flex: 1; min-width: 0; height: 36px; padding: 0; border: 0; outline: 0; background: none; color: var(--w-text); font: var(--w-t-mono); }
	.value input::placeholder { color: var(--w-faint); }
	.value > code { flex: 1; min-width: 0; padding: 8px 0; font: var(--w-t-mono); overflow-wrap: anywhere; }
	.lore-connect-token-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; padding-top: 10px; border-top: var(--w-bw) solid var(--w-line); }
	.lore-connect-token-row code { font: var(--w-t-mono); }
	.lore-connect-token-row span { flex: 1; color: var(--w-mute); font: var(--w-t-small); }
	ol { display: grid; gap: 12px; margin: 0; padding: 0; list-style: none; }
	li { display: grid; gap: 6px; font: var(--w-t-label); }
	.facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 8px 16px; align-items: center; }
	.facts label { color: var(--w-mute); font: var(--w-t-small); }
</style>
