<script lang="ts">
	import { _ } from '$lib/i18n';
	import BaseModal from '../BaseModal.svelte';
	import Notice from '../ui/Notice.svelte';
	import Segmented from '../ui/Segmented.svelte';
	import Select from '../ui/Select.svelte';
	import { channels } from '$lib/channelStore';
	import { getAuthToken } from '$lib/authSession';
	import {
		getLoreBinding,
		promoteLoreFromMessage,
		parseLoreChannelId,
		type LoreChannelBinding,
		type LorePromoteResponse
	} from '$lib/api/lore';
	import type { Message } from '$lib/socket';
	import { getMessageAttachmentActionItems } from '../message/messageAttachmentActions';
	import { rememberPromotes, fetchPromotesForMessage } from '$lib/lorePromoteCache';

	let {
		open = false,
		message = null,
		channelId = '',
		onClose
	}: {
		open?: boolean;
		message?: Message | null;
		channelId?: string;
		onClose: () => void;
	} = $props();

	let attachments = $state<{ fileUrl: string; fileName: string }[]>([]);
	let selectedUrl = $state('');
	let binding = $state<LoreChannelBinding | null>(null);
	let repoChannelId = $state<number | null>(null);
	let path = $state('');
	let branch = $state('main');
	let mode = $state<'binding' | 'direct' | 'stage'>('binding');
	let submitting = $state(false);
	let error = $state('');
	let collision = $state<LorePromoteResponse | null>(null);
	let result = $state<LorePromoteResponse | null>(null);
	let bindingMissing = $state(false);

	$effect(() => {
		if (open && message) {
			attachments = getMessageAttachmentActionItems(message).map((a) => ({
				fileUrl: a.fileUrl,
				fileName: a.fileName
			}));
			selectedUrl = attachments[0]?.fileUrl ?? '';
			result = null;
			collision = null;
			error = '';
			mode = 'binding';
			void loadBinding();
		}
	});

	async function loadBinding(): Promise<void> {
		binding = null;
		bindingMissing = false;
		repoChannelId = null;
		path = '/';
		branch = 'main';
		if (!message) return;
		const numeric = parseLoreChannelId(channelId);
		const token = getAuthToken();
		if (!numeric || !token) return;
		try {
			const b = await getLoreBinding(token, numeric);
			if (b) {
				binding = b;
				repoChannelId = b.repoChannelId;
				path = b.path;
				branch = b.branch;
			} else {
				bindingMissing = true;
			}
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
	}

	let selectedName = $derived(
		attachments.find((a) => a.fileUrl === selectedUrl)?.fileName ?? ''
	);
	let targetPath = $derived(`${path.replace(/\/+$/, '')}/${selectedName}`);

	async function submit(collisionChoice?: 'overwrite'): Promise<void> {
		if (!message || !selectedUrl || submitting) return;
		submitting = true;
		error = '';
		collision = null;
		try {
			const token = getAuthToken();
			if (!token) throw new Error($_('lpm.not_signed_in'));
			const res = await promoteLoreFromMessage(token, {
				messageId: message.id,
				fileUrl: selectedUrl,
				repoChannelId: repoChannelId ?? undefined,
				path: path || undefined,
				branch: branch || undefined,
				mode: mode === 'binding' ? undefined : mode,
				collision: collisionChoice
			});
			if (res.collision) {
				collision = res;
				return;
			}
			result = res;
			// Keep the badge cache warm for this message.
			void fetchPromotesForMessage(message.id);
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		} finally {
			submitting = false;
		}
	}

	/** Every repository belongs to a project channel, so it is chosen by name, never by number. */
	const repositories = $derived($channels.filter((channel) => channel.type === 'lore').map((channel) => ({ value: String(parseLoreChannelId(channel.id) ?? ''), label: channel.name })).filter((option) => option.value));
	const heading = $derived(result ? $_(result.pendingReview ? 'lpm.staged_title' : 'lpm.committed_title') : $_('lpm.title'));
</script>

<BaseModal isOpen={open} {onClose} size="sm" padded title={heading}>
	<div class="promote">
		{#if result}
			<p><code>{selectedName}</code> → <code>{result.pendingReview ? result.reviewBranch : result.path}</code>{#if !result.pendingReview && result.revision?.hash}{' · '}{$_('lpm.rev', { values: { hash: result.revision.hash.slice(0, 7) } })}{/if}</p>
			<p>{$_('lpm.confirm_posted')}</p>
		{:else}
			{#if binding}<p>{$_('lpm.binding', { values: { path: binding.path, branch: binding.branch, mode: binding.mode } })}</p>{:else if bindingMissing}<p>{$_('lpm.no_binding')}</p>{/if}
			{#if attachments.length > 1}<label>{$_('chat.compose.attachment')}<Select ariaLabel={$_('chat.compose.attachment')} options={attachments.map((item) => ({ value: item.fileUrl, label: item.fileName }))} bind:value={selectedUrl} /></label>{/if}
			{#if bindingMissing}<label>{$_('lpm.repo_channel')}<Select ariaLabel={$_('lpm.repo_channel')} placeholder={$_('lpm.choose_repo')} options={repositories} value={repoChannelId ? String(repoChannelId) : ''} onchange={(value) => (repoChannelId = Number(value) || null)} /></label>{/if}
			<label>{$_('lpm.target_path')}<input class="w-field" type="text" bind:value={path} placeholder="/art/concepts/" /><small>{targetPath}</small></label>
			<label>{$_('lpm.branch')}<input class="w-field" type="text" bind:value={branch} /></label>
			<div class="how"><span>{$_('server_policy.mode')}</span><Segmented label={$_('server_policy.mode')} options={[{ value: 'binding', label: $_('lpm.use_binding', { values: { mode: binding?.mode ?? $_('payment_intent.na') } }) }, { value: 'direct', label: $_('lpm.direct') }, { value: 'stage', label: $_('lpm.stage') }]} bind:value={mode} vertical /></div>
			{#if collision}<Notice tone="warn" title={`${$_('lpm.exists')} ${collision.path}`} text={$_('lpm.overwrite_hint')} />{/if}
			{#if error}<Notice title={error} />{/if}
		{/if}
	</div>
	<footer class="w-dialog__foot" slot="footer">
		{#if result}<button type="button" class="w-btn w-btn--primary" onclick={onClose}>{$_('login.wizard.step_done')}</button>
		{:else if collision}
			<button type="button" class="w-btn w-btn--quiet" onclick={() => (collision = null)}>{$_('lpm.choose_path')}</button>
			<button type="button" class="w-btn w-btn--danger" disabled={submitting} onclick={() => submit('overwrite')}>{$_('lpm.overwrite')}</button>
		{:else}
			<button type="button" class="w-btn w-btn--quiet" onclick={onClose}>{$_('common.cancel')}</button>
			<button type="button" class="w-btn w-btn--primary" disabled={submitting || !selectedUrl || !path.startsWith('/') || (bindingMissing && !repoChannelId)} onclick={() => submit()}>{submitting ? $_('lpm.promoting') : mode === 'stage' ? $_('lpm.stage') : $_('lpm.promote')}</button>
		{/if}
	</footer>
</BaseModal>

<style>
	.promote { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; padding-bottom: 20px; }
	p { margin: 0; color: var(--w-mute); font: var(--w-t-ui); overflow-wrap: anywhere; }
	code, small { color: var(--w-text); font: var(--w-t-mono); overflow-wrap: anywhere; }
	small { color: var(--w-mute); }
	label, .how { display: grid; gap: 6px; font: var(--w-t-label); }
	label > :global(.w-select) { justify-content: space-between; height: 40px; }
	.how > :global(.w-seg) { justify-self: start; }
</style>
