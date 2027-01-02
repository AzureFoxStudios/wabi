<!--
	A DM or group conversation in the DMs companion panel (design contract §7.21, §8.10). DMTab's
	row B names it; this view is the stream, one quiet tools row and the composer.
	- Tools row: the message lifetime menu ("Kept 24 hours"), Shared notes, and ⋯ for the map,
	  a payment request and "Turn on experimental encryption" when encryption can start. Its top 4px stay
	  padding: DMTab's row B touch targets reach over them under coarse pointers.
	- The privacy state is said once: by the composer's colophon, or, while sending is paused, by
	  the row that replaces the composer (lib/dm/dmConversationCopy.ts). No privacy pills here,
	  and a failed request is a notice in plain words, never the raw error and never "E2EE".
-->
<script lang="ts">
	import AlbumsAgreement from './media-albums/AlbumsAgreement.svelte';
	import { openMediaAlbumsSurface } from '$lib/mediaAlbumsWorkspace';
	import { afterUpdate, createEventDispatcher, onDestroy, onMount, tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import { cachedE2eeStatus, chooseServerReadable, e2eeStatusRevision, keyIsNewHere, prepareNewConversationEncryption, rekeyE2ee, timesToLook, turnOnE2ee, whyNoKeyHere, worthAnotherLook } from '$lib/dm/dmE2eeState';
	import { canKeepKeys } from '$lib/canKeepKeys';
	import { changeConversation, conversationsChanging } from '$lib/dm/dmE2eeBusy';
	import { aiAccountsToLeaveOut, aiAccountsWithoutKey, peopleWaitedFor } from '$lib/dm/aiAccountsInEncryption';
	import { confirmAction } from '$lib/confirm';
	import type { E2eeRoomStatus } from '$lib/e2ee';
	import { getLineDmResolvedProfile, lineDmAddonStore, setLineDmAddonEnabled } from '$lib/lineDmAddon';
	import { openPreferredMapSurface } from '$lib/mapWorkspace';
	import { belowAtFirst, belowWidth } from '$lib/actions/belowWidth';
	import { followGrowth } from '$lib/actions/followGrowth';
	import { isOwnMessage } from '$lib/messageDelivery';
	import { askPaymentAccess, paymentAccessStore } from '$lib/payments/paymentAccessStore';
	import { channelMessagesStore, channelHasNewerHistory, channelMissedMessages, channels, connected, currentUser, users, serverMembers, getSocket, joinChannel, loadHistory, loadLatestHistory, markChannelAsRead, updateChannelSettings, type Channel, type Message, type User } from '$lib/socket';
	import { missingDeviceParticipantLabel } from '$lib/dmPresentation';
	import { showToast } from '$lib/toast';
	import { isLiveRetention, normalizeMessageRetentionDuration } from '../../../../shared/messageRetention.js';
	import { automaticGateAction, automaticGateKey, dmAutoUpdateKeys, dmReadableByDefault } from '$lib/dm/dmSendPreferences';
	import { createRetentionPick } from '$lib/dm/retentionPick';
	import { cornerBar, MESSAGE_BOX_ZONE } from '$lib/callShell';
	import { dmEncryptionError, dmGateActionView, dmRetentionChoice, dmRetentionControlLabel, dmRetentionOptions, dmRetentionPhrase, dmSendGate, type DmActionError, type DmEncryptionAction, type DmSendGateActionId } from '$lib/dm/dmConversationCopy';
	import { openDeviceList } from '$lib/e2eePlaces';
	import { E2eeElsewhereError } from '$lib/e2eeSendFailure';
	import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import ChatComposer from './chat/ChatComposer.svelte';
	import FileDropOverlay from './chat/FileDropOverlay.svelte';
	import { fileDropZone } from './chat/fileDropZone';
	import ChatMessagesPane from './chat/ChatMessagesPane.svelte';
	import { filterMessages } from './chat/search';
	import { createHistoryReader } from '$lib/historyView';
	import { isSeen } from '$lib/windowing/panelPages';
	import { showNewest, stillFollows } from '$lib/messageViewport';
	import { channelPins, pinnedIn } from '$lib/channelPins';
	import { holdOwnBox } from '$lib/composerHandoff';
	import PinnedMessagesModal from './PinnedMessagesModal.svelte';
	import { formatTypingUsers } from './chat/typing';
	import { channelPaneInTransition, channelPaneOutTransition } from './chat/transitions';
	import SharedConversationNotes from './SharedConversationNotes.svelte';
	import ConversationPayment, { type PaymentPrefill } from '$lib/payments/ConversationPayment.svelte';

	export let channelId: string;
	export let otherUser: User;
	export let channel: Channel | undefined = undefined;

	const dispatch = createEventDispatcher<{ openSettings: { paymentSurface: 'connections' } }>();
	holdOwnBox();
	/** Up to here the notes take the place of the words. */
	const STEPS = [601];
	let chatComposer: ChatComposer;
	// Files dragged in from the desktop are staged in this conversation's composer, as in a
	// channel. Refused while there is no composer to take them (sending paused).
	let isDraggingFiles = false;
	const fileDrop = {
		accepts: () => Boolean(chatComposer),
		onActive: (active: boolean) => { isDraggingFiles = active; },
		onFiles: (files: File[]) => chatComposer?.receiveFiles(files, 'append')
	};
	let messagesContainer: HTMLDivElement;
	let replyingTo: Message | null = null;
	let isTextareaFocused = false;
	let showNotes = false;
	let notesMounted = false;
	let paymentSheet: ConversationPayment;
	let joinedChannelId = '';
	let statusChannelId = '';
	let e2eeStatus: E2eeRoomStatus | null = null;
	$: e2eeBusy = $conversationsChanging.includes(channelId);
	let e2eeChecking = false;
	const looks = timesToLook();
	$: if ($connected) looks.again();
	let e2eeError: DmActionError | null = null;
	let mounted = true;
	let followLatest = true;
	$: showJumpToLatest = (!followLatest || Boolean($channelHasNewerHistory[historyKey])) && messages.length > 0;
	$: missedMessages = $channelMissedMessages[historyKey] || 0;
	let lastMessageKey = '';
	let lastMessages: Message[] | null = null;
	let showPins = false;

	$: activeChannel = $channels.find((entry) => entry.id === channelId) || channel;
	$: isGroup = activeChannel?.type === 'group';
	$: displayName = isGroup ? activeChannel?.name || $_('dmconv.group_message') : otherUser?.username || $_('dm_hub.recipient_unavailable');
	// Reading back, as in a community room: this view has rows of its own (historyView.ts). A live
	// conversation keeps nothing to page through.
	const historyReader = createHistoryReader({
		container: () => messagesContainer,
		following: () => followLatest,
		follow: (latest) => { followLatest = latest; },
		reveal: () => { showNotes = false; }
	});
	$: historyPages = Boolean(channelId) && !isLiveRetention(activeChannel?.autoDeleteAfter);
	let historyKey = '';
	$: historyKey = historyReader.read(historyPages && channelId ? channelId : '') || channelId || '';
	onDestroy(() => historyReader.stop());
	$: messagesForChannel = channelMessagesStore(historyKey);
	$: messages = $messagesForChannel || [];
	$: filteredMessages = filterMessages(messages, '', Number.POSITIVE_INFINITY);
	$: pinnedMessages = pinnedIn(messages, $channelPins[channelId]);
	// The control shows what the server says about this chat (null: it has not said), never a pick that is
	// not saved yet. The menu ticks the pick meanwhile.
	const retentionPick = createRetentionPick((id, value) => updateChannelSettings(id, { autoDeleteAfter: normalizeMessageRetentionDuration(value) }));
	$: savingRetention = $retentionPick?.id === activeChannel?.id ? $retentionPick : null;
	$: retentionValue = dmRetentionChoice(activeChannel);
	$: retentionTicked = savingRetention ? savingRetention.value : retentionValue;
	$: retentionWords = savingRetention?.slow ? $_('profile_settings.saving') : dmRetentionPhrase(retentionValue, $_);
	$: retentionOptions = dmRetentionOptions($_);
	let retentionItems: MenuEntry[] = [];
	$: retentionItems = retentionOptions.map((option) => ({
		id: `kept-${option.value || 'forever'}`,
		label: option.label,
		role: 'menuitemradio',
		checked: option.value === retentionTicked,
		keepCase: true,
		onSelect: () => setRetention(option.value)
	}) as MenuEntry);
	// A device that was refused a key: what needs one stays shut here and says why, everything else is open.
	// It cannot turn encryption on either, so it is not asked what that does to an AI.
	$: noKey = whyNoKeyHere($e2eeStatusRevision);
	// Its key came after a refusal: what was known about this chat is from before it, so the message box waits for the next answer.
	$: keyIsNew = Boolean(channelId) && keyIsNewHere(channelId, $e2eeStatusRevision);
	// It got one after all, because another device was removed: this conversation looks again at once.
	let wasRefused = false;
	$: if (noKey) wasRefused = true;
	else if (wasRefused) { wasRefused = false; looks.again(); if (channelId) void loadE2eeStatus(channelId); }
	$: noKeyError = noKey && (e2eeStatus?.enabled || e2eeStatus?.pendingDefault) ? dmEncryptionError('check', noKey) : null;
	$: sendGate = $_ && ((noKey || keyIsNew) && e2eeStatus?.enabled ? dmSendGate(null) : dmSendGate(e2eeStatus, missingDeviceLabel, noKey ? null : aiWords));
	// The pause itself says that the check failed, so there is no second notice for it.
	$: checkFailed = noKeyError ?? (e2eeError?.action === 'check' && sendGate?.kind === 'checking' ? e2eeError : null);
	// Standing choices (dm/dmSendPreferences.ts) that settle a pause without a click: one attempt
	// per conversation state, and a failure leaves the gate and its button in place.
	const autoGateTried = new Set<string>();
	function settleGateAutomatically(status: E2eeRoomStatus | null, busy: boolean, autoUpdateKeys: boolean, readableByDefault: boolean): void {
		if (!status || !channelId || busy) return;
		const action = automaticGateAction(status, { autoUpdateKeys, readableByDefault });
		if (!action || (action === 'rekey' && whyNoKeyHere())) return;
		const key = automaticGateKey(channelId, action, status);
		if (autoGateTried.has(key)) return;
		autoGateTried.add(key);
		if (action === 'rekey') {
			void updateEncryptionKeys().then((updated) => { if (updated) showToast($_('dmconv.keys_updated'), 'info'); });
		} else {
			void useServerReadable();
		}
	}
	// The middle can show this conversation too: what it changed counts here as well. The first word is this
	// view's own check (see DmConversationView).
	$: sharedStatus = channelId && statusChannelId === channelId && $e2eeStatusRevision ? cachedE2eeStatus(channelId) : null;
	$: if (sharedStatus && e2eeStatus && e2eeStatus !== sharedStatus) e2eeStatus = sharedStatus;
	$: settleGateAutomatically(statusChannelId === channelId ? e2eeStatus : null, e2eeBusy, $dmAutoUpdateKeys, $dmReadableByDefault);

	// Both flags are named here, so the buttons re-render when a request ends or fails.
	$: gateActions = (sendGate?.actions ?? []).map((action) => dmGateActionView(action, { checking: e2eeChecking, busy: e2eeBusy }));
	$: canEncrypt = Boolean(e2eeStatus && !noKey && canKeepKeys() && !e2eeStatus.enabled && !e2eeStatus.pendingDefault && (e2eeStatus.missingUserIds.length === 0 || aiToLeaveOut.length > 0) && (!e2eeStatus.serverReadableSelected || e2eeStatus.serverReadableAllowedByMe));
	$: waitingForDevices = Boolean(e2eeStatus && !e2eeStatus.enabled && !e2eeStatus.pendingDefault && !e2eeStatus.serverReadableSelected && e2eeStatus.missingUserIds.length > 0 && aiToLeaveOut.length === 0);
	let toolItems: MenuEntry[] = [];
	$: toolItems = [
		...(pinnedMessages.length ? [{ id: 'pins', label: $_('pinned.summary.title'), icon: 'pin', hint: String(pinnedMessages.length), onSelect: () => { showPins = true; } } as MenuEntry] : []),
		{ id: 'map', label: $_('dmconv.open_map'), icon: 'map', onSelect: () => void openPreferredMapSurface() },
		...(offersPayment ? [{ id: 'pay', label: $_('ulist.menu_request_payment'), icon: 'send', onSelect: () => openPaymentSheet() } as MenuEntry] : []),
		// Only somebody who once set a wallpaper has one; it is drawn behind every private chat in this panel.
		...(lineDmProfile.wallpaperUrl ? [{ id: 'wallpaper', label: $_('dmconv.wallpaper'), icon: 'image', role: 'menuitemcheckbox', checked: $lineDmAddonStore.enabled, onSelect: () => setLineDmAddonEnabled(!$lineDmAddonStore.enabled) } as MenuEntry] : []),
		...(canEncrypt
			? [{ id: 'encrypt', label: e2eeBusy ? $_('dmconv.turning_on') : $_('dmconv.turn_on_encryption'), icon: 'lock', seal: true, disabled: e2eeBusy, keepCase: true, onSelect: () => void chooseEncryption() } as MenuEntry]
			: [])
	];

	/** Plain words on screen; the raw cause goes to the log only. Null: somebody else is signed in since, and nobody is told. */
	function failed(action: DmEncryptionAction, error: unknown): DmActionError | null {
		if (error) console.warn(`[DM] ${action} failed:`, error);
		return error instanceof E2eeElsewhereError ? null : dmEncryptionError(action, error);
	}

	function runGateAction(id: DmSendGateActionId): void {
		if (id === 'rekey') void updateEncryptionKeys();
		else if (id === 'server-readable') void useServerReadable();
		else if (id === 'enable') void enableE2ee(aiToLeaveOut);
		else { looks.again(); void loadE2eeStatus(channelId, { reportFailure: true }); }
	}

	$: paymentButtonEnabled = Boolean($currentUser?.dbUserId) && $paymentAccessStore.canCreate;
	// As in the message box: asked for when somebody goes for the menu, and an open menu keeps its rows.
	let toolsOpen = false;
	let offersPayment = false;
	$: if (!toolsOpen) offersPayment = paymentButtonEnabled;
	const askAboutPayments = () => { if (!paymentButtonEnabled && $currentUser?.dbUserId) void askPaymentAccess(); };
	const openPaymentSheet = (prefill: PaymentPrefill = {}) => void paymentSheet?.show(prefill);
	$: lineDmProfile = getLineDmResolvedProfile(channelId, $lineDmAddonStore);
	$: missingDeviceLabel = missingDeviceParticipantLabel(peopleWaitedFor(e2eeStatus), [...$serverMembers, ...$users]);
	// AI accounts get no key. Before encryption is on a person is told so and decides (`aiToLeaveOut`);
	// once it is on, a line under the header says it (`aiWithoutKey`).
	$: aiToLeaveOut = aiAccountsToLeaveOut(e2eeStatus);
	$: aiWithoutKey = aiAccountsWithoutKey(e2eeStatus);
	$: aiNames = missingDeviceParticipantLabel(aiToLeaveOut.length ? aiToLeaveOut : aiWithoutKey, [...$serverMembers, ...$users]);
	$: aiWords = aiToLeaveOut.length ? {
		before: $_('dmconv.ai_before', { values: { names: aiNames } }),
		choose: $_('dmconv.ai_choose'),
		turnOn: $_('dmconv.turn_on_encryption'),
		turningOn: $_('dmconv.turning_on')
	} : null;
	$: wallpaperUrl = $lineDmAddonStore.enabled && lineDmProfile.wallpaperUrl ? `url("${lineDmProfile.wallpaperUrl}")` : 'none';
	$: if (channelId && historyKey && channelId !== joinedChannelId) {
		joinedChannelId = channelId;
		showNotes = false;
		notesMounted = false;
		showPins = false;
		joinChannel(channelId);
		loadHistory(historyKey, { limit: 50 });
		followLatest = true;
	}
	$: if (channelId && channelId !== statusChannelId) {
		const requestedChannelId = channelId;
		statusChannelId = requestedChannelId;
		e2eeStatus = cachedE2eeStatus(requestedChannelId);
		looks.again();
		e2eeError = null;
		void loadE2eeStatus(requestedChannelId);
	}

	/** A failed background check says nothing while the room's status is known (see DmConversationView). */
	async function loadE2eeStatus(targetChannelId: string, { reportFailure = false } = {}): Promise<void> {
		e2eeChecking = true;
		try {
			const status = await prepareNewConversationEncryption(targetChannelId);
			if (mounted && channelId === targetChannelId) { e2eeStatus = status; e2eeError = null; }
		} catch (error) {
			if (!mounted || channelId !== targetChannelId) return;
			const wasKnown = Boolean(e2eeStatus);
			e2eeStatus ??= cachedE2eeStatus(targetChannelId);
			if (!e2eeStatus || (reportFailure && wasKnown)) e2eeError = failed('check', error);
			else if (!wasKnown) e2eeError = null;
		} finally {
			if (mounted && channelId === targetChannelId) e2eeChecking = false;
		}
	}

	async function useServerReadable(): Promise<void> {
		await changeConversation(channelId, async (targetChannelId) => {
			e2eeError = null;
			try {
				const status = await chooseServerReadable(targetChannelId);
				if (mounted && channelId === targetChannelId) e2eeStatus = status;
			} catch (error) {
				if (mounted && channelId === targetChannelId) e2eeError = failed('server-readable', error);
			}
		});
	}

	/** Says whether the conversation on screen has new keys now. */
	async function updateEncryptionKeys(): Promise<boolean> {
		let updated = false;
		await changeConversation(channelId, async (targetChannelId) => {
			e2eeError = null;
			try {
				const status = await rekeyE2ee(targetChannelId);
				if (!mounted || channelId !== targetChannelId) return;
				if (status) { e2eeStatus = status; updated = true; }
				else e2eeError = failed('rekey', null);
			} catch (error) {
				if (mounted && channelId === targetChannelId) e2eeError = failed('rekey', error);
			}
		});
		return updated;
	}

	function setRetention(value: string): void {
		if (activeChannel && value !== retentionTicked) void retentionPick.pick(activeChannel.id, value);
	}

	/** The button in the header: with an AI account here the person first reads what it loses. */
	async function chooseEncryption(): Promise<void> {
		const [told, words, targetChannelId] = [aiToLeaveOut, aiWords, channelId];
		if (words && !(await confirmAction({ title: $_('dmconv.ai_confirm_title'), body: `${words.before} ${words.choose}`, confirm: words.turnOn, cancel: $_('common.cancel') }))) return;
		if (channelId === targetChannelId) await enableE2ee(told);
	}

	async function enableE2ee(withoutAiAccounts: number[] = []): Promise<void> {
		await changeConversation(channelId, async (targetChannelId) => {
			e2eeError = null;
			try {
				const status = await turnOnE2ee(targetChannelId, withoutAiAccounts);
				if (!mounted || channelId !== targetChannelId) return;
				if (status) e2eeStatus = status;
				else e2eeError = failed('enable', null);
			} catch (error) {
				if (mounted && channelId === targetChannelId) e2eeError = failed('enable', error);
			}
		});
	}

	function handleReply(message: Message): void {
		replyingTo = message;
		chatComposer?.focus();
	}

	function handleQuickMention(message: Message): void {
		chatComposer?.insertQuickMention(message.user);
	}

	function toggleSharedNotes(): void {
		showNotes = !showNotes;
		if (showNotes) notesMounted = true;
	}

	function markVisibleMessagesRead(): void {
		if (channelId && isSeen(messagesContainer) && messagesContainer?.getClientRects().length) {
			markChannelAsRead(channelId);
		}
	}

	function handleScroll(): void {
		if (!messagesContainer) return;
		followLatest = stillFollows(messagesContainer, followLatest, 80) && !$channelHasNewerHistory[historyKey];
		historyReader.scrolled(messagesContainer);
	}

	async function scrollToLatest(): Promise<void> {
		if ($channelHasNewerHistory[historyKey]) { loadLatestHistory(historyKey); return; }
		followLatest = true;
		await tick();
		messagesContainer?.scrollTo({ top: messagesContainer.scrollHeight, behavior: 'smooth' });
		markVisibleMessagesRead();
	}

	afterUpdate(() => {
		const newest = messages.at(-1);
		const nextKey = `${channelId}:${messages.length}:${newest?.id || ''}`;
		// What this person sends is shown to them, also from further up. What was refused earlier only stays last.
		if (nextKey !== lastMessageKey && lastMessageKey.startsWith(`${channelId}:`) && !lastMessageKey.endsWith(`:${newest?.id}`) && newest?.deliveryState && newest.deliveryState !== 'failed' && isOwnMessage(newest, $currentUser) && !$channelHasNewerHistory[historyKey]) followLatest = true;
		// Also when nothing was added: an encrypted message gets its height when it is opened.
		if (messages !== lastMessages && followLatest) void tick().then(() => { if (followLatest && messagesContainer) showNewest(messagesContainer); });
		lastMessages = messages;
		if (nextKey !== lastMessageKey) {
			lastMessageKey = nextKey;
			markVisibleMessagesRead();
		}
	});

	onMount(() => {
		document.addEventListener('visibilitychange', markVisibleMessagesRead);
		void tick().then(markVisibleMessagesRead);
		let observedSocket: ReturnType<typeof getSocket> = null;
		const onEncryptionUpdate = (payload: { channelId?: string }) => {
			if (payload?.channelId === channelId) void loadE2eeStatus(channelId);
		};
		const bindSocket = () => {
			const next = getSocket();
			if (next === observedSocket) return;
			observedSocket?.off('e2ee-room-updated', onEncryptionUpdate);
			observedSocket = next;
			observedSocket?.on('e2ee-room-updated', onEncryptionUpdate);
			if (next && channelId) void loadE2eeStatus(channelId);
		};
		const onFocus = () => { looks.again(); if (channelId) void loadE2eeStatus(channelId); };
		window.addEventListener('focus', onFocus);
		bindSocket();
		const poll = window.setInterval(() => {
			bindSocket();
			if (channelId && worthAnotherLook(keyIsNew ? null : e2eeStatus && cachedE2eeStatus(channelId), noKey) && !e2eeChecking && !e2eeBusy && looks.due()) void loadE2eeStatus(channelId);
		}, 5000);
		return () => {
			document.removeEventListener('visibilitychange', markVisibleMessagesRead);
			window.removeEventListener('focus', onFocus);
			observedSocket?.off('e2ee-room-updated', onEncryptionUpdate);
			window.clearInterval(poll);
		};
	});

	onDestroy(() => { mounted = false; });
</script>

<div
	class="dm-message-view"
	data-below={belowAtFirst(STEPS)}
	use:belowWidth={STEPS}
	class:wallpaper-enabled={$lineDmAddonStore.enabled && Boolean(lineDmProfile.wallpaperUrl)}
	style:--dm-wallpaper-url={wallpaperUrl}
	style:--dm-wallpaper-opacity={String(lineDmProfile.wallpaperOpacity)}
	style:--dm-wallpaper-blur={`${lineDmProfile.wallpaperBlur}px`}
	style:--dm-wallpaper-size={lineDmProfile.wallpaperSize}
	style:--dm-wallpaper-position={lineDmProfile.wallpaperPosition}
	style:--dm-wallpaper-repeat={lineDmProfile.wallpaperRepeat}
>
	<div class="dm-conversation-tools">
		<div class="dm-tool-row">
			{#if activeChannel}
				<!-- Beside the panel: below it would lie on the tools when they stand in a second line. -->
				<Tooltip text={$_('dmconv.apply_lifetime')} placement="left">
					<Menu items={retentionItems} label={$_('dmconv.keep_new_for')} triggerLabel={savingRetention?.slow ? retentionWords : dmRetentionControlLabel(retentionValue, $_)} aria-busy={savingRetention?.slow || undefined} class="w-select dm-tool-kept" heading={$_('dmconv.keep_new_for')}>
						<Icon name="clock" size={14} /><span class="w-select__value">{retentionWords}</span><Icon name="chevDown" size={16} />
					</Menu>
				</Tooltip>
			{/if}
			<div class="dm-tool-rest">
				<button type="button" class="w-btn w-btn--quiet w-btn--sm dm-tool-notes" aria-pressed={showNotes} on:click={toggleSharedNotes}>
					<Icon name="note" size={14} />{$_('shared_notes.title')}
				</button>
				<Menu items={toolItems} label={$_('dmconv.tools')} triggerLabel={$_('dmconv.tools')} class="w-ibtn w-ibtn--sm" align="end" heading={displayName} bind:open={toolsOpen} onpointerenter={askAboutPayments} onopenchange={(open) => { if (open) askAboutPayments(); }}>
					<Icon name="more" size={16} />
				</Menu>
			</div>
		</div>
		{#if waitingForDevices}
			<p class="dm-tool-wait" role="status">{$_('dmconv.encryption_wait', { values: { who: missingDeviceLabel || $_('dmconv.every_participant'), verb: missingDeviceLabel.includes(',') ? $_('dmconv.verb_have') : $_('dmconv.verb_has') } })}</p>
		{/if}
		{#if aiWithoutKey.length}
			<p class="dm-tool-wait dm-ai-without-key" role="status">{$_('dmconv.ai_after', { values: { names: aiNames } })}</p>
		{/if}
	</div>

	<div class="dm-conversation-content" class:with-notes={showNotes}>
		<div class="dm-conversation-main" use:fileDropZone={fileDrop}>
			{#if isDraggingFiles}<FileDropOverlay />{/if}
			<div class="dm-conversation-messages" bind:this={messagesContainer} on:scroll={handleScroll} use:followGrowth={() => followLatest}>
				<ChatMessagesPane
					currentChannel={channelId}
					messageDomScope="dm-right"
					historyKey={historyPages ? historyKey : ''}
					searchInput=""
					channelDisplayName={displayName}
					{filteredMessages}
					{pinnedMessages}
					firstUnreadMessageId={null}
					channelPaneAnimation={{ enabled: false, preset: 'slip', duration: 120, distance: 18 }}
					searchBackfillBusy={false}
					currentChannelPersistMessages={false}
					isFullHistorySearchRunning={false}
					fullHistorySearchPagesLoaded={0}
					fullHistorySearchStatus=""
					visibleTypingUsers={[]}
					emptyStateIcon={isGroup ? '◎' : '@'}
					emptyStateSubtitle={isGroup ? $_('dmconv.group_empty', { values: { names: activeChannel?.name || $_('dm.this_group') } }) : $_('dmconv.messaging', { values: { name: displayName } })}
					emptyStateActionLabel={$_('dmconv.send_message')}
					canWrite={!sendGate}
					{channelPaneInTransition}
					{channelPaneOutTransition}
					formatTypingUsers={(names: string[]) => formatTypingUsers(names)}
					onSearchCurrentQueryInBrowser={() => {}}
					onToggleFullHistorySearchBackfill={() => {}}
					onReply={handleReply}
					onQuickMention={handleQuickMention}
					onOpenSettings={() => {}}
					onFocusComposer={() => chatComposer?.focus()}
				/>
			</div>
			{#if showJumpToLatest}
				<button type="button" class="dm-jump-latest" aria-label={missedMessages ? $_('messages.jump_latest_label', { values: { count: missedMessages } }) : $_('dmconv.jump_latest')} on:click={() => void scrollToLatest()}>
					{missedMessages ? $_('messages.jump_latest_new', { values: { count: missedMessages } }) : $_('dmconv.latest')}<Icon name="chevDown" size={16} />
				</button>
			{/if}
			<div class="dm-conversation-composer" class:gated={Boolean(sendGate)} use:cornerBar={MESSAGE_BOX_ZONE}>
				<!-- One notice at a time: a failed action comes before the albums request, as in the middle. -->
				{#if e2eeError && !checkFailed}
					<div class="w-notice dm-notice" role="alert">
						<Icon name="alert" size={16} />
						<p class="w-notice__title">{e2eeError.title}</p>
						<p class="w-notice__text">{e2eeError.text}</p>
						<div class="w-notice__actions">
							<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('common.dismiss')} on:click={() => (e2eeError = null)}><Icon name="x" size={16} /></button>
						</div>
					</div>
				{:else if channelId}
					<AlbumsAgreement {channelId} variant="notice" onOpenAlbums={() => openMediaAlbumsSurface(channelId)} />
				{/if}
				{#if !sendGate}
				{#key `${$currentUser?.dbUserId || $currentUser?.id || ''}:${channelId}`}
					<ChatComposer
						bind:this={chatComposer}
						isDMChannel={true}
						{channelId}
						draftSurface="dm-right"
						{paymentButtonEnabled}
						encryptSend={Boolean(e2eeStatus?.enabled)}
						{e2eeStatus}
						bind:replyingTo
						bind:isTextareaFocused
						onOpenPaymentSheet={openPaymentSheet}
					/>
				{/key}
				{:else}
					<div class="w-notice dm-gate" class:w-notice--info={!checkFailed} class:dm-gate--failed={checkFailed} role={checkFailed ? 'alert' : 'status'} data-gate={sendGate.kind}>
						<Icon name={checkFailed ? 'alert' : sendGate.glyph} size={16} />
						<p class="w-notice__title">{checkFailed ? checkFailed.title : sendGate.title}</p>
						<p class="w-notice__text">{#if checkFailed}{checkFailed.text}{:else}{sendGate.text}{#if sendGate.detail}{' '}<span class="dm-gate-detail">{sendGate.detail}</span>{/if}{/if}</p>
						<div class="w-notice__actions">
							{#if checkFailed?.devicesFull}<button type="button" class="w-btn w-btn--sm w-btn--primary" on:click={openDeviceList}>{$_('device_keys.full_button')}</button>{/if}
							{#each gateActions as action (action.id)}
								<button
									type="button"
									class="w-btn w-btn--sm"
									aria-busy={action.busy}
									disabled={action.busy}
									on:click={() => runGateAction(action.id)}
								>{action.label}</button>
							{/each}
						</div>
					</div>
				{/if}
			</div>
		</div>
		{#if notesMounted}
			<div class="dm-conversation-notes" class:hidden={!showNotes}>
				<SharedConversationNotes {channelId} surface="right" />
			</div>
		{/if}
	</div>
</div>

{#if showPins}<PinnedMessagesModal bind:isOpen={showPins} {channelId} {historyKey} name={displayName} />{/if}

{#key channelId}
	<ConversationPayment
		bind:this={paymentSheet}
		{channelId}
		label={isGroup ? displayName : $_('qrp.conv_with', { values: { name: displayName } })}
		kind={isGroup ? 'group' : 'dm'}
		onManageConnections={() => dispatch('openSettings', { paymentSurface: 'connections' })}
	/>
{/key}

<style>
	/* DMs companion conversation (§7.21, §8.10). Roles, type tokens and kit classes only. */
	.dm-message-view {
		position: relative;
		display: flex;
		flex-direction: column;
		width: 100%;
		height: 100%;
		min-width: 0;
		min-height: 0;
		overflow: hidden;
		background: var(--w-bg2);
		color: var(--w-text);
	}
	/* The LINE-style DM add-on's wallpaper, when it is on. */
	.dm-message-view::before {
		content: '';
		position: absolute;
		inset: 0;
		background-image: var(--dm-wallpaper-url);
		background-size: var(--dm-wallpaper-size);
		background-position: var(--dm-wallpaper-position);
		background-repeat: var(--dm-wallpaper-repeat);
		filter: blur(var(--dm-wallpaper-blur));
		opacity: 0;
		pointer-events: none;
	}
	.dm-message-view.wallpaper-enabled::before {
		opacity: var(--dm-wallpaper-opacity);
	}
	.dm-conversation-tools,
	.dm-conversation-content {
		position: relative;
	}

	/* One quiet tools row under DMTab's row B. The top 4px stay padding (DMTab's coarse-pointer
	   row B targets reach over them). */
	.dm-conversation-tools {
		flex: none;
		padding: 4px 12px 4px 16px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	/* How long messages are kept always reads in full: the tools take a second line before it is cut. */
	.dm-tool-row {
		display: flex;
		flex-wrap: wrap;
		align-content: center;
		align-items: center;
		gap: 4px;
		min-height: 36px;
		min-width: 0;
	}
	.dm-tool-row :global(.dm-tool-kept) {
		flex: 0 1 auto;
		height: auto;
		min-height: 28px;
		min-width: 0;
		font: var(--w-t-caption);
		text-align: left;
		white-space: normal;
		cursor: pointer;
	}
	.dm-tool-rest {
		display: flex;
		align-items: center;
		gap: 4px;
		margin-left: auto;
	}
	.dm-tool-notes[aria-pressed='true'] {
		background: var(--w-raise);
		color: var(--w-text);
	}
	.dm-tool-wait {
		margin: 2px 0 6px;
		color: var(--w-mute);
		font: var(--w-t-small);
		text-wrap: pretty;
	}

	.dm-conversation-content {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		flex: 1;
		min-height: 0;
	}
	.dm-conversation-content.with-notes {
		grid-template-columns: minmax(0, 1fr) minmax(260px, 38%);
	}
	.dm-conversation-main {
		position: relative;
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
	}
	.dm-conversation-messages {
		flex: 1;
		min-height: 0;
		overflow-x: hidden;
		overflow-y: auto;
	}
	.dm-conversation-composer {
		flex-shrink: 0;
		min-width: 0;
	}
	/* The paused row stands in the 80px footer band with its top edge on the footer rule (D21);
	   its actions sit under the words here, so it grows upward from there. */
	.dm-conversation-composer.gated {
		display: flex;
		flex-direction: column;
		justify-content: flex-start;
		box-sizing: border-box;
		min-height: var(--w-foot, 80px);
	}
	.dm-conversation-notes {
		min-width: 0;
		min-height: 0;
		border-left: var(--w-bw) solid var(--w-line);
	}
	.dm-conversation-notes.hidden {
		display: none;
	}
	.dm-jump-latest {
		position: absolute;
		right: 16px;
		bottom: calc(var(--w-foot, 80px) + 12px);
		z-index: 1;
		display: inline-flex;
		align-items: center;
		gap: 6px;
		box-sizing: border-box;
		height: 32px;
		padding: 0 10px 0 14px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--w-pill);
		background: var(--w-bg2);
		box-shadow: var(--w-shadow);
		color: var(--w-text);
		font: var(--w-t-label-sm);
		cursor: pointer;
	}
	.dm-jump-latest:hover {
		background: var(--w-raise);
	}
	.dm-jump-latest:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}

	/* The row that replaces the composer while sending is paused; the glyph is the seal. */
	.dm-gate,
	.dm-notice,
	.dm-conversation-composer :global(.albums-agreement-notice) {
		margin: 0 12px 12px;
	}
	.dm-notice,
	.dm-conversation-composer :global(.albums-agreement-notice) {
		margin-top: 8px;
	}
	.dm-gate {
		min-height: 52px;
	}
	.dm-gate > :global(svg:first-child) {
		color: var(--w-seal);
	}
	.dm-gate--failed > :global(svg:first-child) {
		color: var(--w-danger);
	}
	.dm-gate-detail {
		color: var(--w-faint);
	}
	/* The panel is narrow: the actions go under the words. */
	.dm-gate :global(.w-notice__actions) {
		grid-column: 2 / span 2;
		grid-row: auto;
		flex-wrap: wrap;
		justify-self: start;
		margin-top: 8px;
	}

	:global(:where(.dm-message-view[data-below~='601'])) .dm-conversation-content.with-notes { display: flex; flex-direction: column; }
	:global(:where(.dm-message-view[data-below~='601'])) .dm-conversation-content.with-notes .dm-conversation-main { display: none; }
	:global(:where(.dm-message-view[data-below~='601'])) .dm-conversation-content.with-notes .dm-conversation-notes { flex: 1; height: 100%; border-left: 0; }

	/* Touch and the phone shell: every target in the panel reaches 44px. */
	@media (pointer: coarse), (max-width: 768px) {
		.dm-tool-row {
			min-height: 44px;
		}
		.dm-gate :global(.w-btn),
		.dm-tool-row :global(:is(.w-btn, .w-select, .w-ibtn)) {
			min-height: 44px;
		}
		.dm-tool-row :global(.w-ibtn) {
			min-width: 44px;
		}
	}
</style>
