<!--
  Talk directly (docs/plans/2026-12-01-direct-dm-when-server-down.md).
  A direct, unsaved text chat with the other person in a 1:1 encrypted DM while the server is
  unreachable. The two people swap signed codes by hand; lib/directDm/directDmSession.ts makes
  the connection. Closing this dialog, or leaving the conversation, ends the chat and forgets it.
  - Header: "Talk directly" with the retention note "Live only · not saved"; the privacy chip
    says "Experimental encryption" (design contract §9.2), never "secure" or "private".
  - Messages render as plain text only: no links are fetched and nothing is embedded.
-->
<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import BaseModal from './BaseModal.svelte';
	import Icon from './ui/Icon.svelte';
	import { connected } from '$lib/socketConnectionState';
	import { filterOutgoing } from '$lib/outgoingFilter';
	import {
		DIRECT_MESSAGE_MAX_CHARS,
		acceptDirectOffer,
		completeDirectOffer,
		directDm,
		endDirectDm,
		sendDirectMessage,
		startDirectOffer,
		type DirectDmProblem
	} from '$lib/directDm/directDmSession';

	let { channelId, peerUserId, peerName, onClose }: {
		channelId: string;
		peerUserId: number;
		peerName: string;
		onClose: () => void;
	} = $props();

	let step = $state<'choose' | 'paste-offer'>('choose');
	let pasted = $state('');
	let draft = $state('');
	let copyNote = $state('');
	let codeField = $state<HTMLTextAreaElement | null>(null);
	let stream = $state<HTMLElement | null>(null);

	const view = $derived($directDm.channelId === channelId ? $directDm : null);
	const phase = $derived(view?.phase ?? 'idle');
	const waiting = $derived(phase === 'preparing' || phase === 'connecting' || phase === 'securing' || phase === 'answer-ready');
	const showFacts = $derived(phase !== 'idle' && phase !== 'preparing');
	const tooLong = $derived(draft.length > DIRECT_MESSAGE_MAX_CHARS);
	const name = $derived({ values: { name: peerName } });

	function problemText(problem: DirectDmProblem): string {
		return $_(`direct_dm.problem.${problem.replace(/-/g, '_')}`, name);
	}

	function timeOf(at: number): string {
		return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	}

	function close(): void {
		endDirectDm();
		onClose();
	}

	function startAgain(): void {
		endDirectDm();
		step = 'choose';
		pasted = '';
		copyNote = '';
	}

	async function create(): Promise<void> {
		copyNote = '';
		pasted = '';
		await startDirectOffer({ channelId, peerUserId });
	}

	async function reply(): Promise<void> {
		copyNote = '';
		const code = pasted;
		pasted = '';
		await acceptDirectOffer({ channelId, peerUserId }, code);
	}

	async function connect(): Promise<void> {
		await completeDirectOffer(pasted);
		if ($directDm.phase !== 'offer-ready') pasted = '';
	}

	async function copy(code: string): Promise<void> {
		try {
			await navigator.clipboard.writeText(code);
			copyNote = $_('direct_dm.copied');
		} catch {
			codeField?.select();
			copyNote = $_('direct_dm.copy_manual');
		}
	}

	async function send(): Promise<void> {
		const typed = draft;
		if (!typed.trim() || tooLong) return;
		const text = filterOutgoing(typed);
		if (text === null) return;
		// Out of the field at once: a second press would send the same words again.
		draft = '';
		// Whatever goes wrong here ends the chat. The words wait in the field for the next one.
		if (!(await sendDirectMessage(text))) draft = draft ? `${typed}\n${draft}` : typed;
	}

	function composerKey(event: KeyboardEvent): void {
		// Enter that ends a word of an input method is not Enter. Safari says so by 229 only.
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			void send();
		}
	}

	// Keep the newest message in view.
	$effect(() => {
		void view?.messages.length;
		void tick().then(() => stream?.scrollTo({ top: stream.scrollHeight }));
	});

	// Leaving the conversation ends the chat: nothing outlives this dialog.
	onDestroy(() => endDirectDm());
</script>

<BaseModal isOpen={true} onClose={close} size="md" padded title={$_('direct_dm.title')} note={$_('privacy.retention.live')}>
	<div class="direct-dm" data-phase={phase}>
		<p class="direct-dm__truth">
			<span class="w-seal" title={$_('privacy.sentence.experimental_encryption')}><Icon name="lock" size={13} />{$_('privacy.state.experimental_encryption')}</span>
		</p>

		{#if $connected}
			<div class="w-notice w-notice--info" role="status">
				<Icon name="info" size={16} />
				<p class="w-notice__text">{$_('direct_dm.server_back')}</p>
			</div>
		{/if}

		{#if phase === 'idle'}
			{#if step === 'choose'}
				<p class="direct-dm__lead">{$_('direct_dm.intro', name)}</p>
				<p class="direct-dm__hint">{$_('direct_dm.ip_warning', name)}</p>
				<div class="direct-dm__actions">
					<button type="button" class="w-btn w-btn--quiet" onclick={() => { step = 'paste-offer'; }}>{$_('direct_dm.have_code')}</button>
					<button type="button" class="w-btn w-btn--primary" onclick={create}>{$_('direct_dm.create')}</button>
				</div>
			{:else}
				<p class="direct-dm__hint">{$_('direct_dm.ip_warning', name)}</p>
				<label class="direct-dm__label" for="direct-dm-offer">{$_('direct_dm.offer_label', name)}</label>
				<textarea id="direct-dm-offer" class="w-field direct-dm__code" rows="4" spellcheck="false" autocomplete="off" bind:value={pasted}></textarea>
				<div class="direct-dm__actions">
					<button type="button" class="w-btn w-btn--quiet" onclick={() => { step = 'choose'; pasted = ''; }}>{$_('direct_dm.back')}</button>
					<button type="button" class="w-btn w-btn--primary" disabled={!pasted.trim()} onclick={reply}>{$_('direct_dm.make_reply')}</button>
				</div>
			{/if}
		{:else if phase === 'offer-ready' || phase === 'answer-ready'}
			<label class="direct-dm__label" for="direct-dm-mine">{phase === 'offer-ready' ? $_('direct_dm.your_code') : $_('direct_dm.your_reply')}</label>
			<textarea id="direct-dm-mine" class="w-field direct-dm__code" rows="4" readonly spellcheck="false" bind:this={codeField} value={view?.myCode ?? ''}></textarea>
			<div class="direct-dm__row">
				<p class="direct-dm__hint">{phase === 'offer-ready' ? $_('direct_dm.send_code', name) : $_('direct_dm.send_reply', name)}</p>
				<button type="button" class="w-btn w-btn--sm" onclick={() => copy(view?.myCode ?? '')}><Icon name="copy" size={14} />{$_('direct_dm.copy')}</button>
			</div>
			{#if copyNote}<p class="direct-dm__hint" role="status">{copyNote}</p>{/if}
			{#if phase === 'offer-ready'}
				<label class="direct-dm__label" for="direct-dm-reply">{$_('direct_dm.reply_label')}</label>
				<textarea id="direct-dm-reply" class="w-field direct-dm__code" class:w-field--error={Boolean(view?.problem)} rows="4" spellcheck="false" autocomplete="off" bind:value={pasted}></textarea>
				{#if view?.problem}<p class="w-field-error" role="alert">{problemText(view.problem)}</p>{/if}
				<div class="direct-dm__actions">
					<button type="button" class="w-btn w-btn--primary" disabled={!pasted.trim()} onclick={connect}>{$_('direct_dm.connect')}</button>
				</div>
			{:else}
				<div class="w-loadline" aria-hidden="true"></div>
				<p class="direct-dm__hint" role="status">{$_('direct_dm.connecting')}</p>
			{/if}
		{:else if waiting}
			<div class="w-loadline" aria-hidden="true"></div>
			<p class="direct-dm__hint" role="status">
				{phase === 'preparing' ? $_('direct_dm.preparing') : phase === 'securing' ? $_('direct_dm.securing') : $_('direct_dm.connecting')}
			</p>
		{/if}

		{#if phase === 'open' || ((phase === 'ended' || phase === 'failed') && (view?.messages.length ?? 0) > 0)}
			<div class="direct-dm__stream" role="log" aria-live="polite" aria-label={$_('direct_dm.title')} bind:this={stream}>
				{#each view?.messages ?? [] as message (message.id)}
					<div class="direct-dm__message" class:mine={message.mine}>
						<p class="direct-dm__meta"><b>{message.mine ? $_('direct_dm.you') : peerName}</b> <time>{timeOf(message.at)}</time></p>
						<p class="direct-dm__text">{message.text}</p>
					</div>
				{:else}
					<p class="direct-dm__hint">{$_('direct_dm.empty')}</p>
				{/each}
			</div>
		{/if}

		{#if phase === 'open'}
			<div class="direct-dm__composer">
				<label class="visually-hidden" for="direct-dm-draft">{$_('direct_dm.message_label', name)}</label>
				<textarea id="direct-dm-draft" class="w-field" class:w-field--error={tooLong} rows="2" placeholder={$_('direct_dm.message_placeholder', name)} bind:value={draft} onkeydown={composerKey}></textarea>
				<button type="button" class="w-btn w-btn--primary" disabled={!draft.trim() || tooLong} onclick={send}><Icon name="send" size={14} />{$_('direct_dm.send')}</button>
			</div>
			{#if tooLong}<p class="w-field-error" role="alert">{$_('direct_dm.too_long')}</p>{/if}
		{/if}

		{#if (phase === 'ended' || phase === 'failed') && view?.problem}
			<div class="w-notice w-notice--warn" role="alert">
				<Icon name="alert" size={16} />
				<p class="w-notice__text">{problemText(view.problem)}</p>
				<div class="w-notice__actions">
					<button type="button" class="w-btn w-btn--sm" onclick={startAgain}>{$_('direct_dm.start_again')}</button>
				</div>
			</div>
		{/if}

		{#if showFacts}
			<dl class="w-facts direct-dm__facts">
				<dt>{$_('direct_dm.fact_route')}</dt><dd>{$_('calls.route_direct')}</dd>
				<dt>{$_('direct_dm.fact_pq')}</dt>
				<dd data-pq={view?.pq === null ? 'pending' : view?.pq ? 'on' : 'off'}>{view?.pq === null ? $_('direct_dm.pq_pending') : view?.pq ? $_('direct_dm.pq_on') : $_('direct_dm.pq_off')}</dd>
				{#if view?.myFingerprint}<dt>{$_('direct_dm.fact_your_device')}</dt><dd class="direct-dm__fp">{view.myFingerprint}</dd>{/if}
				{#if view?.peerFingerprint}<dt>{$_('direct_dm.fact_their_device')}</dt><dd class="direct-dm__fp">{view.peerFingerprint}</dd>{/if}
			</dl>
			{#if phase === 'open' && view?.peerFingerprint}<p class="direct-dm__hint">{$_('direct_dm.fingerprint_hint', name)}</p>{/if}
		{/if}

		{#if phase === 'open'}
			<div class="direct-dm__actions">
				<button type="button" class="w-btn" onclick={close}>{$_('direct_dm.end')}</button>
			</div>
		{/if}
	</div>
</BaseModal>

<style>
	.direct-dm {
		display: grid;
		gap: var(--space-3);
		min-width: 0;
	}
	.direct-dm__truth {
		margin: 0;
	}
	.direct-dm__lead {
		margin: 0;
		font: var(--w-t-ui);
		color: var(--w-text);
	}
	.direct-dm__hint {
		margin: 0;
		font: var(--w-t-small);
		color: var(--w-mute);
	}
	.direct-dm__label {
		font: var(--w-t-label);
		color: var(--w-text);
	}
	.direct-dm__code {
		width: 100%;
		box-sizing: border-box;
		font-family: var(--w-mono);
		font-size: calc(12px * var(--w-fs, 1));
		word-break: break-all;
		resize: vertical;
	}
	.direct-dm__row,
	.direct-dm__actions,
	.direct-dm__composer {
		display: flex;
		gap: var(--space-2);
		align-items: flex-start;
	}
	.direct-dm__row {
		justify-content: space-between;
	}
	.direct-dm__actions {
		justify-content: flex-end;
	}
	.direct-dm__composer textarea {
		flex: 1;
		min-width: 0;
		resize: vertical;
	}
	.direct-dm__stream {
		display: grid;
		gap: var(--space-2);
		max-height: min(46dvh, 420px);
		overflow-y: auto;
		padding-block: var(--space-2);
		border-block: var(--w-bw, 1px) solid var(--w-line);
	}
	.direct-dm__message {
		min-width: 0;
	}
	.direct-dm__meta {
		margin: 0;
		font: var(--w-t-small);
		color: var(--w-mute);
	}
	.direct-dm__meta b {
		font-weight: 500;
		color: var(--w-text);
	}
	.direct-dm__meta time {
		font-family: var(--w-mono);
	}
	.direct-dm__text {
		margin: 0;
		font: var(--w-t-ui);
		color: var(--w-text);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.direct-dm__facts dd {
		overflow-wrap: anywhere;
	}
	.direct-dm__fp {
		font-family: var(--w-mono);
	}
</style>
