<script lang="ts">
	/**
	 * The small conversation in the Scratchpad tray: its last messages, and one line to answer with. The
	 * tray makes a new one for every conversation, so what was typed for one person never stands there for
	 * the next. The words stay in the field until the message is on its way, and one that did not go out
	 * says so under itself, as in the conversation.
	 */
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { expandInputWithChatAlias } from '$lib/chatEnhancements';
	import { isForWabi } from '$lib/commands/forWabi';
	import { readSettingsCommand } from '$lib/commands/settingsCommands';
	import { cornerBar, MESSAGE_BOX_ZONE } from '$lib/callShell';
	import { channels } from '$lib/channelStore';
	import { composerDrafts, draftOf } from '$lib/composerDraftState';
	import { composerEnhancementSettingsStore } from '$lib/composerEnhancements';
	import { settleComposerText } from '$lib/composerSendSettlement';
	import { dmSendGate } from '$lib/dm/dmConversationCopy';
	import { cachedE2eeStatus, deviceHasKey, e2eeStatusRevision, ensureE2eeStatus, keyIsNewHere, refreshE2eeStatus, timesToLook, whyNoKeyHere } from '$lib/dm/dmE2eeState';
	import { hasRoomKey } from '$lib/e2ee';
	import { captureGroupAccess } from '$lib/groupAccess';
	import { channelMessages, isUnsentRow, sendMessage } from '$lib/messageStore';
	import { inFewWords, type FewWords } from '$lib/inFewWords';
	import { quoteState } from '$lib/messageQuote';
	import { canReactToMessages } from '$lib/messagePermissions';
	import { userHasModeratorTools } from '$lib/moderationDeleteMode';
	import { currentUser } from '$lib/presenceStore';
	import { pollAside } from '$lib/polls/alone';
	import { readPollCommand } from '$lib/polls/block';
	import PollUnder from '$lib/polls/PollUnder.svelte';
	import type { Message, User } from '$lib/socket-types';
	import { connected } from '$lib/socketConnectionState';
	import { isCovered } from '$lib/spoilers';
	import { showToast, toast } from '$lib/toast';
	import { unsentActs } from '$lib/unsentActions';
	import { isOwnMessage } from '$lib/userLookupStore';
	import { outgoingWords } from './chat/outgoingWords';
	import MessageDeliveryRow from './message/MessageDeliveryRow.svelte';
	import PrivacyBadge from './PrivacyBadge.svelte';
	import Icon from './ui/Icon.svelte';

	let { channelId, other, onopen }: { channelId: string; other: User; onopen: () => void } = $props();
	const id = untrack(() => channelId);
	const uid = $props.id();

	let rows = $derived((($channelMessages[id] ?? []) as Message[]).slice(-8));
	let list = $state<HTMLDivElement>();
	$effect(() => { void rows; if (list) list.scrollTop = list.scrollHeight; });

	// Who can read this conversation, and whether it can take a message now: the same rules as in the
	// conversation itself. Until that is known, sending waits.
	let policy = $derived.by(() => { void $e2eeStatusRevision; return cachedE2eeStatus(id); });
	// An encrypted one takes a message only where this device can seal it: it holds the key of the conversation, which is known
	// without a line too, or it asked for one of its own and got it. Until then this stays shut, as it does after a refusal.
	let sealed = $derived(Boolean(policy?.enabled));
	let refused = $derived(Boolean(whyNoKeyHere($e2eeStatusRevision)));
	let hasKey = $state(false);
	let keyWaits = $derived(Boolean(policy?.enabled) && !refused && (keyIsNewHere(id, $e2eeStatusRevision) || !(hasKey || hasRoomKey(id, policy!))));
	let canSend = $derived(!dmSendGate(policy) && !(sealed && refused) && !keyWaits);
	let channel = $derived($channels.find((one) => one.id === id));
	let channelType = $derived(channel?.type || 'dm');
	// Asked again each time this opens, so a conversation that became ready is not held.
	onMount(() => { if (policy) void refreshE2eeStatus(id).catch((error) => console.warn('[tray] conversation status unavailable', error)); });
	$effect(() => { if (!policy || keyIsNewHere(id, $e2eeStatusRevision)) ensureE2eeStatus(id); });

	// The key: asked for as soon as it turns out that this is encrypted, and when the line is back, because a place can have come
	// free meanwhile. Without an answer it is asked for again, as often as in the conversation itself.
	const looks = timesToLook();
	let asking = 0, unanswered = false;
	async function askForKey(): Promise<void> {
		asking += 1;
		try {
			const has = await deviceHasKey();
			unanswered = false;
			// What was known of the conversation can be from before this key.
			if (has && keyWaits) await refreshE2eeStatus(id);
			hasKey = has;
		} catch (error) {
			unanswered = true;
			console.warn('[tray] no answer about the key yet', error);
		} finally { asking -= 1; }
	}
	$effect(() => { if (sealed && $connected) untrack(() => { looks.again(); void askForKey(); }); });
	onMount(() => {
		const poll = setInterval(() => { if (sealed && (keyWaits || (refused && unanswered)) && !asking && looks.due()) void askForKey(); }, 5000);
		return () => clearInterval(poll);
	});

	const draft = composerDrafts.open(id, captureGroupAccess(id), 'tray');
	let text = $state(draft.initial?.text ?? '');
	let sending = $state(draft.isSending());
	let notSent = $state(false);
	let field = $state<HTMLInputElement>();
	let maxLength = $derived($composerEnhancementSettingsStore.splitLargeMessagesInputMaxLength);
	$effect(() => draft.save(draftOf(text)));
	onDestroy(draft.onSendState((pending, update) => {
		sending = pending;
		if (update) text = update(draftOf(text)).text;
	}));

	/** Commands work in the conversation itself. True when `typed` is one, and the person has been told. */
	function forWabi(typed: string): boolean {
		if (!isForWabi(typed, userHasModeratorTools($currentUser))) return false;
		const submitted = text;
		// Those two are never a message, in the conversation itself neither.
		toast($_('qrp.command_elsewhere'), readPollCommand(typed) || readSettingsCommand(typed) ? { tone: 'warning' } : {
			tone: 'warning', timeout: 8000, action: $_('room_cmd.send_as_message'), onAction: () => { if (text === submitted) void send(true); }
		});
		return true;
	}

	async function send(asMessage = false): Promise<void> {
		if (sending || !canSend || !text.trim()) return;
		const typed = expandInputWithChatAlias(text);
		if (!asMessage && forWabi(typed)) return;
		const out = outgoingWords(typed);
		if (!out) return;
		if (!out.words) { showToast($_('chat_composer.empty_after_processing'), 'warning'); return; }
		const submitted = text;
		draft.save(draftOf(submitted));
		const transaction = draft.beginSend();
		if (!transaction) return;
		notSent = false;
		try {
			const result = await sendMessage(id, out.text, 'text', { isSpoiler: out.spoiler });
			if (result.ok === false) notSent = !result.told;
			else transaction.settle((now) => settleComposerText(now, { expectedText: submitted, text: '', entities: [], spoiler: false, clearSpoiler: false }));
		} finally { transaction.finish(); }
	}

	let closed = false;
	onDestroy(() => { closed = true; });
	/** An unsent message comes back into this field, behind what stands there. False when it does not fit, or when there is no field: while sending is paused, or since the tray was folded. */
	function takeBack(_channelId: string, words: string): boolean {
		const next = text.trim() ? `${text.trim()} ${words}` : words;
		if (closed || !canSend || next.length > maxLength) return false;
		text = next;
		void tick().then(() => field?.focus());
		return true;
	}
	// What one line cannot hold is corrected in the conversation itself.
	const actsOf = (row: Message) => isUnsentRow(row)
		? unsentActs(id, row, row.replyTo || row.entities?.length || row.isSpoiler || row.text.includes('\n') ? null : takeBack)
		: null;
	/** Nothing can be uncovered here, so what is covered stays covered. What its writer still has to send stands as it was typed. */
	function shortOf(row: Message): FewWords {
		const typed = isUnsentRow(row) && (row.type ?? 'text') === 'text' && quoteState(row, () => false) === 'open';
		return typed ? { words: row.text, own: true } : $inFewWords(row, id);
	}
	/** A poll is the same card as in the conversation, with the other words of the message above it. */
	function pollOf(row: Message): { source: string; words: string } | null {
		if (quoteState(row, $isCovered, channel?.forceSpoiler === true) !== 'open') return null;
		const { poll, rest } = pollAside(row.text ?? '');
		return poll ? { source: poll, words: rest.trim() ? $inFewWords(row, id, rest).words : '' } : null;
	}

	function handleKeydown(event: KeyboardEvent): void {
		// Enter that ends a word of an input method is not Enter.
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key !== 'Enter' || event.shiftKey) return;
		event.preventDefault();
		void send();
	}

	const time = (at: number | undefined): string => at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
</script>

<section class="micro-dm" aria-label={$_('qrp.conv_with', { values: { name: other.username } })}>
	<div class="micro-dm-list" bind:this={list}>
		{#each rows as row (row.id || row.clientMessageId)}
			{@const own = row.senderStableId === $currentUser?.id || isOwnMessage(row, $currentUser)}
			{@const poll = pollOf(row)}
			{@const short = poll ? { words: poll.words, own: true } : shortOf(row)}
			<div class="micro-dm-row" class:own class:micro-dm-row--poll={poll}>
				<span class="micro-dm-meta">{time(row.timestamp)}</span>
				{#if short.words}<span class="micro-dm-text" class:micro-dm-text--quiet={!short.own} id={`${uid}-${row.id}`}>{short.words}</span>{/if}
				{#if poll}<PollUnder id={short.words ? undefined : `${uid}-${row.id}`} source={poll.source} place={{ channelId: id, messageId: row.id, clientMessageId: row.clientMessageId ?? '', authorId: row.userId, canVote: canReactToMessages($currentUser, channel) }} />{/if}
				<MessageDeliveryRow ownMessage={own} deliveryState={row.deliveryState} deliveryOutcome={row.deliveryOutcome} deliveryError={row.deliveryError} about={`${uid}-${row.id}`} acts={actsOf(row)} />
			</div>
		{:else}
			<p class="micro-dm-empty">{$_('qrp.no_messages')}</p>
		{/each}
	</div>
	<div class="micro-dm-foot" use:cornerBar={MESSAGE_BOX_ZONE}>
		{#if canSend}
			<div class="micro-dm-compose">
				<label class="w-field w-field--chrome micro-dm-field">
					<input
						type="text"
						bind:this={field}
						bind:value={text}
						maxlength={maxLength}
						placeholder={$_('chat.compose.placeholder_dm', { values: { name: other.username } })}
						aria-label={$_('chat.compose.placeholder_dm', { values: { name: other.username } })}
						aria-describedby={notSent ? `${uid}-error` : undefined}
						onkeydown={handleKeydown}
					/>
				</label>
				<button
					type="button"
					class="w-ibtn w-ibtn--sm w-ibtn--edge micro-dm-send"
					aria-label={$_('camera.send')}
					aria-disabled={sending || !text.trim()}
					aria-busy={sending}
					onclick={() => void send()}
				>
					<Icon name="send" size={16} />
				</button>
			</div>
			{#if notSent}<p class="micro-dm-error" id={`${uid}-error`} role="alert">{$_('qrp.not_sent')}</p>{/if}
		{:else}
			<div class="micro-dm-paused" role="status">
				<p class="micro-dm-paused-text">{$_('qrp.paused')}</p>
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={onopen}>{$_('qrp.open_in_dms')}</button>
			</div>
		{/if}
		<div class="micro-dm-colophon">
			<PrivacyBadge variant="colophon" input={{ channelType, policy }} room={other.username} />
		</div>
	</div>
</section>

<style>
	.micro-dm {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-height: 0;
	}
	.micro-dm-list {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		gap: 6px;
		min-height: 0;
		overflow-y: auto;
		padding: 6px 16px 4px;
	}
	.micro-dm-empty {
		margin: 0;
		padding: 8px 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.micro-dm-row {
		display: flex;
		flex-direction: column;
		gap: 2px;
		align-self: flex-start;
		max-width: 92%;
	}
	.micro-dm-row.own {
		align-self: flex-end;
		text-align: end;
	}
	.micro-dm-row--poll {
		width: 92%;
	}
	/* The tray is low: the words, what became of them and what can be done fit under each other. */
	.micro-dm-row :global(.message-delivery-row),
	.micro-dm-row :global(.message-delivery-acts) {
		margin-block: 0;
	}
	.micro-dm-row.own :global(.message-delivery-acts) {
		justify-content: flex-end;
	}
	.micro-dm-meta {
		color: var(--w-faint);
		font: var(--w-t-micro);
	}
	.micro-dm-text {
		color: var(--w-text);
		font: var(--w-t-small);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	/* Words about a message ("Image", "Spoiler"), not its own. */
	.micro-dm-text--quiet {
		color: var(--w-mute);
	}
	.micro-dm-foot {
		flex: none;
	}
	.micro-dm-compose {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 6px 12px 10px 16px;
	}
	.micro-dm-field {
		flex: 1 1 auto;
	}
	:global(:root) .micro-dm-field > input[type='text'] {
		min-height: 0;
		height: 100%;
		padding: 0;
		border: 0;
		border-radius: 0;
		background: transparent;
		box-shadow: none;
		color: var(--w-text);
		font: inherit;
		outline: none;
	}
	.micro-dm-send[aria-disabled='true'] {
		opacity: 0.45;
		cursor: not-allowed;
	}
	.micro-dm-error {
		margin: 0;
		padding: 0 16px 4px;
		color: var(--w-danger);
		font: var(--w-t-small);
	}
	.micro-dm-paused {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 4px 8px;
		padding: 6px 12px 6px 16px;
	}
	.micro-dm-paused-text {
		flex: 1 1 160px;
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.micro-dm-paused .w-btn:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}
	/* Who can read this conversation: the composer's colophon (§7.20), under the field. */
	.micro-dm-colophon {
		min-width: 0;
		padding: 0 12px 8px 16px;
	}
</style>
