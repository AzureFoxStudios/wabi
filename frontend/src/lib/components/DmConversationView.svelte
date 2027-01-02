<!--
  A DM or group conversation on center stage (design contract §7.23 DM row, §8.10).
  - Masthead 96 (the shared rule at y = 96, level with the DMs hub): row A is back, the avatar
    28, the name in --w-t-title and the seal chip (PrivacyBadge, which owns every privacy word),
    then call, video and "Move to side panel"; row B is presence or the members, then the
    conversation's tools: Turn on experimental encryption (when it can start), the message
    lifetime menu ("Kept 24 hours") and Shared notes / Group settings. Phones keep one 52px bar;
    row B's tools move into its ⋯ sheet, where the lifetime is one row that opens its own sheet.
  - Stream and composer as in chat. While sending is paused the composer is replaced by one row
    that names the state and the one thing to do (lib/dm/dmConversationCopy.ts); a failed request
    is a notice in plain words, never the raw error and never "E2EE".
  - StageBar is not mounted over the DM split layout (MainLayout), so this view draws its own
    row A with the same type and kit instead of calling setStageHeader.
-->
<script lang="ts">
	import AlbumsAgreement from './media-albums/AlbumsAgreement.svelte';
	import { closedDmNotices } from '$lib/dm/dmClosedNotices';
	import { openMediaAlbumsSurface } from '$lib/mediaAlbumsWorkspace';
	import { _ } from '$lib/i18n';
  import { afterUpdate, createEventDispatcher, onDestroy, onMount, tick } from 'svelte';
  import { writable } from 'svelte/store';
  import { layoutStore } from '$lib/layoutStore';
  import { selectedDmChannelId, dmOtherUser } from '$lib/layoutStoreStates';
  import { belowAtFirst, belowWidth } from '$lib/actions/belowWidth';
  import { phoneHere } from '$lib/windowing/phoneHere';
  import { followGrowth } from '$lib/actions/followGrowth';
  import { isOwnMessage } from '$lib/messageDelivery';
  import { channelMessagesStore, channelHasNewerHistory, channelMissedMessages, currentUser, channels, users, serverMembers, connected, getSocket, joinChannel, loadHistory, loadLatestHistory, markChannelAsRead, socket, updateChannelSettings } from '$lib/socket';
  import { isLiveRetention, normalizeMessageRetentionDuration } from '../../../../shared/messageRetention.js';
  import { roomRetention } from '$lib/retentionDisplay';
  import { brandName } from '$lib/branding';
  import { callMode, incomingCall, isInCall, outgoingCall } from '$lib/callingStateStores';
  import { callRefusalKey, isGuestAccount } from '$lib/guestAccount';
  import { hasBotMember } from '$lib/dm/botSwitch';
  import { createBotSwitch } from '$lib/dm/botWorkspaceToggle';
  import { startCall, startGroupCall, type GroupCallRingingTarget } from '$lib/calling';
  import { activeTransfers, incomingFileOffers, showFullList, transferHistory } from '$lib/fileTransfers';
  import { getUserIdentityKey } from '$lib/localNicknames';
  import { showToast } from '$lib/toast';
  import { inkFor } from '$lib/theme/identity';
  import { automaticGateAction, automaticGateKey, dmAutoUpdateKeys, dmReadableByDefault } from '$lib/dm/dmSendPreferences';
  import { createRetentionPick } from '$lib/dm/retentionPick';
  import { leaveRow } from '$lib/dm/leaveConversation';
  import { cornerBar, MESSAGE_BOX_ZONE } from '$lib/callShell';
  import { dmCallStartError, dmEncryptionError, dmGateActionView, dmRetentionChoice, dmRetentionControlLabel, dmRetentionOptions, dmRetentionPhrase, dmSendGate, type DmActionError, type DmEncryptionAction, type DmSendGateActionId } from '$lib/dm/dmConversationCopy';
  import { openDeviceList } from '$lib/e2eePlaces';
  import { E2eeElsewhereError } from '$lib/e2eeSendFailure';
  import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
  import Icon from '$lib/components/ui/Icon.svelte';
  import Menu from '$lib/components/ui/Menu.svelte';
  import Tooltip from '$lib/components/ui/Tooltip.svelte';
  import PrivacyBadge from './PrivacyBadge.svelte';
  import GroupAvatar from './GroupAvatar.svelte';
  import ChatComposer from './chat/ChatComposer.svelte';
  import FileDropOverlay from './chat/FileDropOverlay.svelte';
  import { fileDropZone } from './chat/fileDropZone';
  import ChatMessagesPane from './chat/ChatMessagesPane.svelte';
  import GroupSettingsPanel from './GroupSettingsPanel.svelte';
  import SharedConversationNotes from './SharedConversationNotes.svelte';
  import DirectDmDialog from './DirectDmDialog.svelte';
  import { hasPeerConnection } from '$lib/mediaCapabilities';
  import { formatTypingUsers } from './chat/typing';
  import { channelPaneInTransition, channelPaneOutTransition } from './chat/transitions';
  import { filterMessages } from './chat/search';
  import { createHistoryReader } from '$lib/historyView';
  import { isSeen } from '$lib/windowing/panelPages';
  import { showNewest, stillFollows } from '$lib/messageViewport';
  import { channelPins, pinnedIn } from '$lib/channelPins';
  import { holdOwnBox } from '$lib/composerHandoff';
  import PinnedMessagesModal from './PinnedMessagesModal.svelte';
  import ConversationPayment, { type PaymentPrefill } from '$lib/payments/ConversationPayment.svelte';
  import { askPaymentAccess, paymentAccessStore, paymentRefusalKey } from '$lib/payments/paymentAccessStore';
  import { doesConversationPaymentLaunchMatch, pendingConversationPaymentLaunch, takeConversationPaymentLaunch, type PendingConversationPaymentLaunch } from '$lib/payments/paymentLaunch';
  import type { Channel, Message, User } from '$lib/socket-types';
  import { resolveDmOtherUser } from '$lib/dmConversations';
  import { groupRecipientSummary, livePresenceForUser, missingDeviceParticipantLabel } from '$lib/dmPresentation';
  import { mediaUrl } from '$lib/mediaUrl';
  import ProfileMedia from './ProfileMedia.svelte';
  import { cachedE2eeStatus, chooseServerReadable, e2eeStatusRevision, keyIsNewHere, prepareNewConversationEncryption, rekeyE2ee, timesToLook, turnOnE2ee, whyNoKeyHere, worthAnotherLook } from '$lib/dm/dmE2eeState';
  import { canKeepKeys } from '$lib/canKeepKeys';
  import { changeConversation, conversationsChanging } from '$lib/dm/dmE2eeBusy';
  import { aiAccountsToLeaveOut, aiAccountsWithoutKey, peopleWaitedFor } from '$lib/dm/aiAccountsInEncryption';
  import { confirmAction } from '$lib/confirm';
  import type { E2eeRoomStatus } from '$lib/e2ee';

  export let context: 'center' | 'right' = 'right';
  export let channelIdProp: string | null = null;
  export let otherUserProp: User | null = null;
  export let channelProp: Channel | null = null;
  const dispatch = createEventDispatcher<{ openSettings: { paymentSurface: 'connections' } }>();
  holdOwnBox();

  let lastJoinedChannelId = '';
  /** Below a 720px conversation the Shared notes / Group settings words hide (see the
   *  container rule), so their tooltips switch on to name the glyph. */
  let conversationWidth = 0;
  /** Widths at which its head and its notices change (see the styles). */
  const STEPS = [560, 640, 720];
  $: toolWordsHidden = conversationWidth > 0 && conversationWidth < 720;

  $: channelId = channelIdProp ?? $selectedDmChannelId;
  $: channel = (channelId ? ($channels || []).find((c: { id: string }) => c.id === channelId) || null : null) ?? channelProp;
  $: isGroup = channel?.type === 'group';
  $: layoutOtherUser = context === 'right' ? $dmOtherUser : null;
  $: otherUser = otherUserProp ?? layoutOtherUser ?? resolveDmOtherUser(channel, $currentUser, $users, $serverMembers);
  $: recipientPresence = isGroup ? 'unavailable' : livePresenceForUser(otherUser, $users, $connected);
  $: recipientPresenceLabel = recipientPresence === 'active' ? $_('user.status.online') : recipientPresence === 'away' ? $_('user.status.away') : recipientPresence === 'busy' ? $_('profile_settings.presence_busy') : recipientPresence === 'offline' ? $_('user.status.offline') : '';
  $: groupParticipants = groupRecipientSummary(channel, $currentUser, [...$serverMembers, ...$users]);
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
  // Reading back, as in a community room: this view has rows of its own (historyView.ts). A live
  // conversation keeps nothing to page through.
  const historyReader = createHistoryReader({
    center: context === 'center',
    container: () => chatContainer,
    following: () => followLatest,
    follow: (latest) => { followLatest = latest; },
    reveal: () => { showNotes = false; showGroupSettings = false; }
  });
  $: historyPages = Boolean(channelId) && !isLiveRetention(channel?.autoDeleteAfter);
  let historyKey = '';
  $: historyKey = historyReader.read(historyPages && channelId ? channelId : '') || channelId || '';
  onDestroy(() => historyReader.stop());
  $: messagesForChannel = channelMessagesStore(historyKey);
  $: messages = $messagesForChannel || [];
  $: if (channelId && historyKey && channelId !== lastJoinedChannelId) {
    lastJoinedChannelId = channelId;
    showGroupSettings = false;
    showNotes = false;
    notesMounted = false;
    showPins = false;
    e2eeError = null;
    joinChannel(channelId);
    loadHistory(historyKey, { limit: 50 });
    followLatest = true;
  }
  $: filteredMessages = filterMessages(messages, '', Number.POSITIVE_INFINITY);
  $: pinnedMessages = pinnedIn(messages, $channelPins[channelId ?? '']);
  $: channelDisplayName = isGroup ? (channel?.name || $_('dmconv.group_message')) : (otherUser?.username || otherUser?.handle || $_('dm_hub.recipient_unavailable'));
  // The control shows what the server says about this chat (null: it has not said), never a pick that is
  // not saved yet. The menu ticks the pick meanwhile.
  const retentionPick = createRetentionPick((id, value) => updateChannelSettings(id, { autoDeleteAfter: normalizeMessageRetentionDuration(value) }));
  $: savingRetention = $retentionPick?.id === channel?.id ? $retentionPick : null;
  $: retentionValue = dmRetentionChoice(channel);
  $: retentionTicked = savingRetention ? savingRetention.value : retentionValue;
  $: retentionWords = savingRetention?.slow ? $_('profile_settings.saving') : dmRetentionPhrase(retentionValue, $_);
  $: retentionOptions = dmRetentionOptions($_);

  function setRetention(value: string): void {
    if (channel && value !== retentionTicked) void retentionPick.pick(channel.id, value);
  }

  // "Keep new messages for": one radio menu, the same rows on desktop and in the phone sheet.
  let retentionItems: MenuEntry[] = [];
  $: retentionItems = retentionOptions.map((option) => ({
    id: `kept-${option.value || 'forever'}`,
    label: option.label,
    role: 'menuitemradio',
    checked: option.value === retentionTicked,
    keepCase: true,
    onSelect: () => setRetention(option.value)
  }) as MenuEntry);

  // Phones: the ⋯ sheet has one "Kept 24 hours" row that opens the choices as their own sheet.
  let headerActions: HTMLDivElement | undefined;
  let keptSheetAnchor: HTMLElement | null = null;
  let keptSheetOpen = false;

  function openKeptSheet(): void {
    keptSheetAnchor = headerActions?.querySelector<HTMLElement>('.dm-header-more') ?? headerActions ?? null;
    // After the ⋯ sheet has closed and handed focus back, so the two sheets never overlap.
    window.setTimeout(() => {
      keptSheetOpen = true;
    }, 0);
  }

  const isMobile = phoneHere();
  $: phone = $isMobile;

  let replyingTo: Message | null = null;
  let isTextareaFocused = false;
  let chatContainer: HTMLDivElement | undefined;
  let chatComposer: ChatComposer;
  let followLatest = true;
  $: showJumpToLatest = (!followLatest || Boolean($channelHasNewerHistory[historyKey])) && messages.length > 0;
  $: missedMessages = $channelMissedMessages[historyKey] || 0;
  let lastMessageKey = '';
  let lastMessages: Message[] | null = null;
  let showPins = false;
  let showGroupSettings = false;
  let showNotes = false;
  let notesMounted = false;
  // Files dragged in from the desktop are staged in this conversation's composer, as in a
  // channel. Refused while there is no composer to take them (sending paused, settings or notes open).
  let isDraggingFiles = false;
  const fileDrop = {
    accepts: () => Boolean(chatComposer) && !showGroupSettings && !showNotes,
    onActive: (active: boolean) => { isDraggingFiles = active; },
    onFiles: (files: File[]) => chatComposer?.receiveFiles(files, 'append')
  };

  // ── E2EE conversation state ──────────────────────────────────────────────
  let e2eeStatus: E2eeRoomStatus | null = null;
  /** Whose status that is. Right after a switch it is still the last conversation's. */
  let statusChannelId = '';

  // Server unreachable for a few seconds: a 1:1 encrypted DM offers a direct, unsaved chat
  // (lib/directDm, docs/plans/2026-12-01-direct-dm-when-server-down.md). The delay keeps a
  // brief reconnect from flashing the notice.
  const SERVER_DOWN_AFTER_MS = 4000;
  let serverDown = false;
  let serverDownTimer: ReturnType<typeof setTimeout> | null = null;
  let directOpen = false;
  let directChannelId: string | null = null;
  $: trackServerReachability($connected);
  function trackServerReachability(isConnected: boolean): void {
    if (serverDownTimer) clearTimeout(serverDownTimer);
    serverDownTimer = null;
    if (isConnected) {
      serverDown = false;
      // A closed "Can't reach the server" notice may come back once, at the next outage.
      for (const key of [...closedDmNotices]) if (key.endsWith(':direct')) closedDmNotices.delete(key);
      return;
    }
    serverDownTimer = setTimeout(() => { serverDown = true; }, SERVER_DOWN_AFTER_MS);
  }
  onDestroy(() => { if (serverDownTimer) clearTimeout(serverDownTimer); });
  function directPeerUserId(user: User | null): number | null {
    const raw = user?.dbUserId ?? (typeof user?.id === 'string' ? Number(user.id.replace(/^user-/, '')) : Number.NaN);
    return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  $: directPeerId = isGroup ? null : directPeerUserId(otherUser);
  $: canTalkDirectly = serverDown && e2eeEnabled && directPeerId !== null && hasPeerConnection();
  // Another conversation closes the dialog, and the dialog ends the chat as it goes.
  $: if (channelId !== directChannelId) {
    directChannelId = channelId;
    directOpen = false;
  }
  $: e2eeBusy = $conversationsChanging.includes(channelId ?? '');
  let e2eeChecking = false;
  const looks = timesToLook();
  $: if ($connected) looks.again();
  let e2eeError: DmActionError | null = null;

  // One notice above the composer at a time, each closable (owner, 2026-12-03: "one closable
  // warning"). A failed action outranks the outage notice, which outranks the missing-keys notice;
  // the albums request shows only when none of them does. Send gates are not notices: they stay,
  // because sending really is paused.
  type DmNotice = 'error' | 'direct' | 'albums';
  let closedRevision = 0;
  function noticeOpen(id: string | null, kind: DmNotice, _revision: number): boolean {
    return Boolean(id) && !closedDmNotices.has(`${id}:${kind}`);
  }
  function closeNotice(kind: DmNotice): void {
    if (kind === 'error') e2eeError = null;
    else if (channelId) closedDmNotices.add(`${channelId}:${kind}`);
    closedRevision += 1;
  }
  // The pause itself says that the check failed: no second notice, and no chip that is still checking.
  $: checkFailed = noKeyError ?? (e2eeError?.action === 'check' && sendGate?.kind === 'checking' ? e2eeError : null);
  $: errorNotice = Boolean(e2eeError && !checkFailed);
  $: dmNotice = (errorNotice ? 'error'
    : canTalkDirectly && noticeOpen(channelId, 'direct', closedRevision) ? 'direct'
    : 'albums') as DmNotice;

  $: e2eeEnabled = !!e2eeStatus?.enabled;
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
  // The side panel can show this conversation too: what it changed counts here as well. The first word is
  // this view's own check, because only that one gives this device a key and turns encryption on. Until
  // then the message field would open for a conversation that is about to be encrypted.
  $: sharedStatus = channelId && statusChannelId === channelId && $e2eeStatusRevision ? cachedE2eeStatus(channelId) : null;
  $: if (sharedStatus && e2eeStatus && e2eeStatus !== sharedStatus) e2eeStatus = sharedStatus;
  $: settleGateAutomatically(statusChannelId === channelId ? e2eeStatus : null, e2eeBusy, $dmAutoUpdateKeys, $dmReadableByDefault);

  // An older server-readable room (or one this member chose server-readable) whose devices are
  // all ready can start experimental encryption for new messages.
  $: canEncrypt = Boolean(e2eeStatus && !noKey && canKeepKeys() && !e2eeStatus.enabled && !e2eeStatus.pendingDefault && (e2eeStatus.missingUserIds.length === 0 || aiToLeaveOut.length > 0) && (!e2eeStatus.serverReadableSelected || e2eeStatus.serverReadableAllowedByMe));
  $: waitingForDevices = Boolean(e2eeStatus && !e2eeStatus.enabled && !e2eeStatus.pendingDefault && !e2eeStatus.serverReadableSelected && e2eeStatus.missingUserIds.length > 0 && aiToLeaveOut.length === 0);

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

  // Both flags are named here, so the buttons re-render when a request ends or fails.
  $: gateActions = (sendGate?.actions ?? []).map((action) => dmGateActionView(action, { checking: e2eeChecking, busy: e2eeBusy }));

  /**
   * Background checks (open, focus, reconnect, the poll) run often. A failed one changes nothing
   * while this device already knows the room's status, so it says nothing; it is reported only
   * when there is no status at all (the gate shows it) or when the person asked to check.
   */
  async function loadE2eeStatus(targetChannelId: string | null, { reportFailure = false } = {}): Promise<void> {
    if (!targetChannelId) {
      e2eeStatus = null;
      return;
    }
    if (statusChannelId !== targetChannelId) {
      statusChannelId = targetChannelId;
      e2eeStatus = cachedE2eeStatus(targetChannelId);
      looks.again();
    }
    e2eeChecking = true;
    try {
      const status = await prepareNewConversationEncryption(targetChannelId);
      if (channelId === targetChannelId) {
        e2eeStatus = status;
        e2eeError = null;
      }
    } catch (error) {
      if (channelId !== targetChannelId) return;
      // Turning encryption on can fail after the server has said how things stand.
      const wasKnown = Boolean(e2eeStatus);
      e2eeStatus ??= cachedE2eeStatus(targetChannelId);
      if (!e2eeStatus || (reportFailure && wasKnown)) { e2eeError = failed('check', error); return; }
      console.warn('[DM] background privacy check failed; keeping the known status:', error);
      if (!wasKnown) e2eeError = null;
    } finally {
      if (channelId === targetChannelId) e2eeChecking = false;
    }
  }

  async function useServerReadable(): Promise<void> {
    await changeConversation(channelId, async (targetChannelId) => {
      e2eeError = null;
      try {
        const status = await chooseServerReadable(targetChannelId);
        if (channelId === targetChannelId) e2eeStatus = status;
      } catch (error) {
        if (channelId === targetChannelId) e2eeError = failed('server-readable', error);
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
        if (channelId !== targetChannelId) return;
        if (status) { e2eeStatus = status; updated = true; }
        else e2eeError = failed('rekey', null);
      } catch (error) {
        if (channelId === targetChannelId) e2eeError = failed('rekey', error);
      }
    });
    return updated;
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
        if (channelId !== targetChannelId) return;
        if (status) e2eeStatus = status;
        else e2eeError = failed('enable', null);
      } catch (error) {
        if (channelId === targetChannelId) e2eeError = failed('enable', error);
      }
    });
  }

  $: void loadE2eeStatus(channelId);

  function handleReply(msg: Message) {
    replyingTo = msg;
    chatComposer?.focus();
  }

  function markVisibleMessagesRead(): void {
    if (channelId && isSeen(chatContainer) && chatContainer?.getClientRects().length) {
      markChannelAsRead(channelId);
    }
  }

  function handleScroll(): void {
    if (!chatContainer) return;
    followLatest = stillFollows(chatContainer, followLatest) && !$channelHasNewerHistory[historyKey];
    historyReader.scrolled(chatContainer);
  }

  async function scrollToLatest(): Promise<void> {
    if ($channelHasNewerHistory[historyKey]) { loadLatestHistory(historyKey); return; }
    followLatest = true;
    await tick();
    chatContainer?.scrollTo({ top: chatContainer.scrollHeight, behavior: 'smooth' });
    markVisibleMessagesRead();
  }

  afterUpdate(() => {
    const newest = messages.at(-1);
    const nextKey = `${channelId}:${messages.length}:${newest?.id || ''}`;
    // What this person sends is shown to them, also from further up. What was refused earlier only stays last.
    if (nextKey !== lastMessageKey && lastMessageKey.startsWith(`${channelId}:`) && !lastMessageKey.endsWith(`:${newest?.id}`) && newest?.deliveryState && newest.deliveryState !== 'failed' && isOwnMessage(newest, $currentUser) && !$channelHasNewerHistory[historyKey]) followLatest = true;
    // Also when nothing was added: an encrypted message gets its height when it is opened.
    if (messages !== lastMessages && followLatest) void tick().then(() => { if (followLatest && chatContainer) showNewest(chatContainer); });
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

  async function handleClose() {
    if (showNotes) {
      showNotes = false;
      return;
    }
    if (showGroupSettings) {
      showGroupSettings = false;
      return;
    }
    if (context === 'center') {
      const closedChannelId = channelId;
      layoutStore.closeCenterDm();
      await tick();
      const row = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-dm-channel-id]'))
        .find((node) => node.dataset.dmChannelId === closedChannelId);
      row?.focus();
    } else {
      layoutStore.closeDM();
    }
  }

  function handleToggleSurface() {
    if (!channelId) return;
    if (isGroup && channel) {
      if (context === 'right') layoutStore.openCenterGroupDm(channelId, channel);
      else layoutStore.openGroupDM(channelId, channel);
      return;
    }
    if (context === 'right') {
      layoutStore.openCenterDm(channelId, otherUser);
    } else {
      layoutStore.openDM(channelId, otherUser);
    }
  }

  function toggleSharedNotes(): void {
    showNotes = !showNotes;
    if (showNotes) {
      notesMounted = true;
      showGroupSettings = false;
    }
  }

  function toggleGroupSettings(): void {
    showGroupSettings = !showGroupSettings;
    if (showGroupSettings) showNotes = false;
  }

  // ── A DM with a bot: may it change notes, whiteboards and albums here? (groups: Group settings)
  const botChat = writable({ id: '', asked: false });
  const botSwitch = createBotSwitch(botChat);
  $: withBot = !isGroup && hasBotMember(channel?.members ?? [], [...$serverMembers, ...$users]);
  $: botChat.set({ id: channelId ?? '', asked: withBot });
  $: botsMayEdit = $botSwitch.value === true;
  $: botSwitchHint = $botSwitch.state === 'unavailable' ? $_('bot_workspace.load_error') : $_('bot_workspace.hint');

  async function toggleBots(): Promise<void> {
    if (!(await botSwitch.save(!botsMayEdit))) showToast($_('bot_workspace.save_error'), 'error');
  }

  // ── Calls (the same paths as the DMs companion) ──────────────────────────
  // A direct call (or one ringing out) is said in the header; any direct or group call, or one
  // ringing in, blocks a new one (startCall refuses it). A voice room does not.
  $: callActive = ($isInCall && $callMode === 'direct') || Boolean($outgoingCall);
  $: callBlocked = callActive || Boolean($incomingCall) || ($isInCall && $callMode === 'group');
  $: callWord = callActive ? (Boolean($outgoingCall) && !$isInCall ? $_('chat_header.calling') : $_('chat_header.call_active')) : '';
  $: callBlockedWord = callBlocked ? (callWord || $_('dmconv.another_call')) : '';
  $: callTarget = isGroup ? (channel?.name || $_('dmconv.the_group')) : channelDisplayName;
  $: canCall = Boolean($socket) && (isGroup ? channel?.type === 'group' : Boolean(otherUser) && !isGuestAccount($currentUser));

  async function startConversationCall(withVideo: boolean): Promise<void> {
    const live = $socket;
    if (!live || callBlocked) return;
    try {
      if (isGroup && channel) {
        const myStableId = $currentUser?.dbUserId ? `user-${$currentUser.dbUserId}` : $currentUser?.id;
        const invitees = new Map<string, GroupCallRingingTarget>();
        for (const memberId of channel.members || []) {
          if (!memberId || memberId === myStableId) continue;
          if (memberId.startsWith('user-')) {
            const dbUserId = Number.parseInt(memberId.substring(5), 10);
            const member = [...$users, ...$serverMembers].find((u) => u.dbUserId === dbUserId);
            invitees.set(memberId, { stableUserId: memberId, username: member?.username || $_('upop.role_member') });
            continue;
          }
          const member = [...$users, ...$serverMembers].find((u) => u.id === memberId);
          if (member) {
            const stableUserId = typeof member.dbUserId === 'number' ? `user-${member.dbUserId}` : member.id;
            invitees.set(stableUserId, { stableUserId, username: member.username });
          }
        }
        await startGroupCall(live, channel.id, channel.name || $_('channel_type.group'), withVideo, {
          localDisplayName: $currentUser?.username || $_('dmconv.user_suffix', { values: { brand: brandName } }),
          invitees: Array.from(invitees.values())
        });
      } else if (otherUser) {
        await startCall(live, getUserIdentityKey(otherUser), withVideo, { scope: 'dm', displayName: otherUser.username });
      }
    } catch (error) {
      console.warn(`[Call] ${isGroup ? 'group' : 'DM'} ${withVideo ? 'video' : 'voice'} call failed to start:`, error);
      const refused = callRefusalKey(error);
      showToast(refused ? $_(refused) : dmCallStartError(error, withVideo), 'error');
    }
  }

  // ── Payments: the composer's menu, "/pay", and "Request payment" from the People list ────────────
  let paymentSheet: ConversationPayment;
  const openPaymentSheet = (prefill: PaymentPrefill = {}) => void paymentSheet?.show(prefill);
  $: paymentButtonEnabled = Boolean($currentUser?.dbUserId) && $paymentAccessStore.canCreate;
  $: void askForMoney($pendingConversationPaymentLaunch, isGroup ? null : otherUser);
  async function askForMoney(launch: PendingConversationPaymentLaunch | null, user: User | null): Promise<void> {
    if (!takeConversationPaymentLaunch(launch, user)) return;
    const refusal = paymentRefusalKey(await askPaymentAccess());
    await tick();
    // The answer can take a while: the form opens in the chat with this person or not at all.
    if (isGroup || !doesConversationPaymentLaunchMatch(launch, otherUser)) return;
    if (refusal) showToast($_(refusal), 'warning');
    else openPaymentSheet();
  }

  // Phones keep one bar: row B's tools and the calls move into ⋯.
  let phoneMenuItems: MenuEntry[] = [];
  $: phoneMenuItems = [
    ...(canCall
      ? [
          { id: 'voice', label: $_('dmconv.call_named', { values: { name: callTarget } }), icon: 'phone', keepCase: true, disabled: callBlocked, hint: callBlockedWord || undefined, onSelect: () => void startConversationCall(false) },
          { id: 'video', label: $_('dmconv.video_call_named', { values: { name: callTarget } }), icon: 'video', keepCase: true, disabled: callBlocked, hint: callBlockedWord || undefined, onSelect: () => void startConversationCall(true) }
        ] as MenuEntry[]
      : []),
    ...(pinnedMessages.length ? [{ id: 'pins', label: $_('pinned.summary.title'), icon: 'pin', hint: String(pinnedMessages.length), onSelect: () => { showPins = true; } } as MenuEntry] : []),
    { id: 'notes', label: showNotes ? $_('dm.back_to_messages') : $_('shared_notes.title'), icon: 'note', onSelect: toggleSharedNotes },
    ...(isGroup ? [{ id: 'group', label: showGroupSettings ? $_('dmconv.back_to_group_messages') : $_('dm.group_settings'), icon: 'users', onSelect: toggleGroupSettings } as MenuEntry] : []),
    ...(withBot ? [{ id: 'bots', label: $_('bot_workspace.short'), role: 'menuitemcheckbox', checked: botsMayEdit, disabled: $botSwitch.state !== 'ready', keepCase: true, onSelect: () => void toggleBots() } as MenuEntry] : []),
    ...(canTalkDirectly ? [{ id: 'direct', label: $_('direct_dm.notice_action'), icon: 'link', keepCase: true, onSelect: () => { directOpen = true; } } as MenuEntry] : []),
    ...(canEncrypt ? [{ id: 'encrypt', label: e2eeBusy ? $_('dmconv.turning_on') : $_('dmconv.turn_on_encryption'), icon: 'lock', seal: true, disabled: e2eeBusy, keepCase: true, onSelect: () => void chooseEncryption() } as MenuEntry] : []),
    ...(channelId && channel
      ? [{ id: 'kept', label: retentionWords, icon: 'clock', keepCase: true, hint: $_('login.auth.change_server_link'), onSelect: openKeptSheet } as MenuEntry]
      : []),
    // There is no row of side panels over a private chat on a phone, so this is the way back to a file somebody offered.
    ...($incomingFileOffers.length || $activeTransfers.length || $transferHistory.length
      ? [{ id: 'transfers', label: $_('places.transfers'), icon: 'transfers', hint: $incomingFileOffers.length ? $_('rstub.incoming', { values: { count: $incomingFileOffers.length } }) : undefined, onSelect: () => { showFullList(); layoutStore.openRightPanel('transfers'); } } as MenuEntry]
      : []),
    ...(channel ? [leaveRow(channel, $_)] : [])
  ];
</script>

<div class="dm-conversation" class:phone data-below={belowAtFirst(STEPS)} use:belowWidth={STEPS} bind:clientWidth={conversationWidth} use:fileDropZone={fileDrop}>
  {#if isDraggingFiles}<FileDropOverlay />{/if}
  <header class="dm-header" class:dm-header--phone={phone}>
    <div class="dm-header-a">
      <Tooltip text={context === 'center' ? $_('dmconv.back_conversations') : $_('dmconv.close_dm')} placement="bottom">
        <button type="button" class="w-ibtn dm-header-back" on:click={handleClose} aria-label={context === 'center' ? $_('dmconv.back_conversations') : $_('dmconv.close_dm')}>
          <Icon name="chevLeft" />
        </button>
      </Tooltip>
      <span class="dm-header-lead">
        {#if isGroup && channel}
          <span class="dm-header-avatar dm-header-avatar--group" aria-hidden="true"><GroupAvatar {channel} size={28} /></span>
        {:else if otherUser?.profilePicture}
          <ProfileMedia class="dm-header-avatar" src={mediaUrl(otherUser.profilePicture)} decorative />
        {:else}
          <span class="dm-header-avatar dm-header-avatar--stamp" style={$inkFor(otherUser?.roleColor || otherUser?.color)} aria-hidden="true">{channelDisplayName.charAt(0).toUpperCase()}</span>
        {/if}
        <h2 class="dm-header-name">
          {channelDisplayName}
        </h2>
<!-- Said once per screen: the composer's colophon carries the state while it is shown,
             so the masthead chip appears only while sending is paused and there is no colophon. -->
        {#if sendGate && !checkFailed}
                <PrivacyBadge
          variant="popover-trigger"
          input={{ channelType: isGroup ? 'group' : 'dm', policy: e2eeStatus }}
          retention={roomRetention(channel)}
          showRetention={false}
          room={channelDisplayName}
          placement="bottom"
          class="dm-header-seal"
        />
        {/if}
      </span>
      <div class="dm-header-actions" bind:this={headerActions}>
        {#if callActive && !phone}
          <span class="w-tag dm-header-call" role="status" aria-live="polite"><span class="w-dot w-dot--online"></span>{callWord}</span>
        {/if}
        {#if phone}
          <Menu
            items={phoneMenuItems}
            label={$_('dm.conversation_actions')}
            triggerLabel={$_('dm.conversation_actions')}
            class="w-ibtn dm-header-more"
            align="end"
            heading={channelDisplayName}
            subheading={isGroup ? groupParticipants || null : [recipientPresenceLabel, otherUser?.handle ? `@${otherUser.handle}` : ''].filter(Boolean).join(' · ') || null}
          >
            <Icon name="more" />
          </Menu>
        {:else}
          {#if canCall}
            <Tooltip text={callBlockedWord ? $_('dmconv.call_named_blocked', { values: { name: callTarget, status: callBlockedWord } }) : $_('dmconv.call_named', { values: { name: callTarget } })} placement="bottom">
              <button type="button" class="w-ibtn" aria-label={$_('dmconv.call_named', { values: { name: callTarget } })} disabled={callBlocked} on:click={() => void startConversationCall(false)}><Icon name="phone" /></button>
            </Tooltip>
            <Tooltip text={callBlockedWord ? $_('dmconv.video_call_named_blocked', { values: { name: callTarget, status: callBlockedWord } }) : $_('dmconv.video_call_named', { values: { name: callTarget } })} placement="bottom">
              <button type="button" class="w-ibtn" aria-label={$_('dmconv.video_call_named', { values: { name: callTarget } })} disabled={callBlocked} on:click={() => void startConversationCall(true)}><Icon name="video" /></button>
            </Tooltip>
          {/if}
          <Tooltip text={context === 'right' ? $_('panels.open_in_stage') : $_('dmconv.move_side')} placement="bottom">
            <button type="button" class="w-ibtn" aria-label={context === 'right' ? $_('panels.open_in_stage') : $_('dmconv.move_side')} on:click={handleToggleSurface}>
              <Icon name={context === 'right' ? 'expand' : 'sidebarRight'} />
            </button>
          </Tooltip>
        {/if}
      </div>
    </div>
    {#if !phone}
      <div class="dm-header-b">
        <p class="dm-header-sub">
          {#if isGroup}
            <span class="dm-header-kind">{$_('channel_type.group')}</span>
            <span class="dm-header-detail" title={groupParticipants}>{groupParticipants || ((channel?.members?.length || channel?.memberUsers?.length) ? $_('dmconv.n_members', { values: { count: channel?.members?.length || channel?.memberUsers?.length } }) : $_('dmconv.members_loading'))}</span>
          {:else if otherUser}
            {#if recipientPresenceLabel}
              <span class="dm-header-presence" data-presence={recipientPresence}><span class="dm-header-presence-dot" aria-hidden="true"></span>{recipientPresenceLabel}</span>
            {/if}
            {#if otherUser.handle}<span class="dm-header-detail">@{otherUser.handle}</span>{/if}
          {:else}
            <span class="dm-header-detail" role="status">{$_('dmconv.recipient_missing')}</span>
          {/if}
        </p>
        <div class="dm-header-tools">
          {#if canTalkDirectly}
            <!-- Also reachable after the "Can't reach the server" notice is closed. -->
            <button type="button" class="w-btn w-btn--sm dm-header-direct" on:click={() => (directOpen = true)}>
              <Icon name="link" size={14} />{$_('direct_dm.notice_action')}
            </button>
          {/if}
          {#if canEncrypt}
            <Tooltip text={$_('dmconv.apply_new_messages')} placement="bottom">
              <button type="button" class="w-btn w-btn--sm dm-header-encrypt" aria-busy={e2eeBusy} disabled={e2eeBusy} on:click={() => void chooseEncryption()}>
                <Icon name="lock" size={14} />{e2eeBusy ? $_('dmconv.turning_on') : $_('dmconv.turn_on_encryption')}
              </button>
            </Tooltip>
          {/if}
          {#if channelId && channel}
            <Tooltip text={$_('dmconv.apply_lifetime')} placement="bottom">
              <Menu
                items={retentionItems}
                label={$_('dmconv.keep_new_for')}
                triggerLabel={savingRetention?.slow ? retentionWords : dmRetentionControlLabel(retentionValue, $_)}
                aria-busy={savingRetention?.slow || undefined}
                class="w-select dm-header-kept"
                align="end"
                heading={$_('dmconv.keep_new_for')}
              >
                <Icon name="clock" size={14} /><span class="w-select__value">{retentionWords}</span><Icon name="chevDown" size={16} />
              </Menu>
            </Tooltip>
          {/if}
          {#if pinnedMessages.length}
            <Tooltip text={$_('pinned.summary.title')} placement="bottom">
              <button type="button" class="w-btn w-btn--quiet w-btn--sm dm-pins-action" aria-haspopup="dialog" aria-label={`${$_('pinned.summary.title')}: ${pinnedMessages.length}`} on:click={() => (showPins = true)}>
                <Icon name="pin" size={14} /><span class="w-count">{pinnedMessages.length}</span>
              </button>
            </Tooltip>
          {/if}
          <Tooltip text={$_('shared_notes.title')} placement="bottom" disabled={!toolWordsHidden}>
            <button type="button" class="w-btn w-btn--quiet w-btn--sm dm-notes-action" aria-pressed={showNotes} on:click={toggleSharedNotes}>
              <Icon name="note" size={14} /><span class="dm-tool-label">{$_('shared_notes.title')}</span>
            </button>
          </Tooltip>
          {#if withBot}
            <Tooltip text={botSwitchHint} placement="bottom">
              <button type="button" class="w-btn w-btn--quiet w-btn--sm dm-bots-action" role="switch" aria-checked={botsMayEdit} disabled={$botSwitch.state !== 'ready'} on:click={() => void toggleBots()}>
                <Icon name={botsMayEdit ? 'check' : 'pencil'} size={14} /><span>{$_(botsMayEdit ? 'bot_workspace.short_on' : 'bot_workspace.short_off')}</span>
              </button>
            </Tooltip>
          {/if}
          {#if isGroup}
            <Tooltip text={$_('dm.group_settings')} placement="bottom" disabled={!toolWordsHidden}>
              <button type="button" class="w-btn w-btn--quiet w-btn--sm dm-group-action" aria-pressed={showGroupSettings} on:click={toggleGroupSettings}>
                <Icon name="users" size={14} /><span class="dm-tool-label">{$_('dm.group_settings')}</span>
              </button>
            </Tooltip>
          {/if}
        </div>
      </div>
    {/if}
  </header>

  {#if phone && keptSheetAnchor}
    <Menu
      items={retentionItems}
      label={$_('dmconv.keep_new_for')}
      anchor={keptSheetAnchor}
      bind:open={keptSheetOpen}
      align="end"
      heading={$_('dmconv.keep_new_for')}
    />
  {/if}

  {#if waitingForDevices}
    <p class="dm-header-wait" role="status">{$_('dmconv.encryption_wait', { values: { who: missingDeviceLabel || $_('dmconv.every_participant'), verb: missingDeviceLabel.includes(',') ? $_('dmconv.verb_have') : $_('dmconv.verb_has') } })}</p>
  {/if}

  {#if aiWithoutKey.length}
    <p class="dm-header-wait dm-ai-without-key" role="status">{$_('dmconv.ai_after', { values: { names: aiNames } })}</p>
  {/if}

  <div class="dm-stream" class:hidden={showGroupSettings || showNotes}>
    <div
      class="dm-messages"
      bind:this={chatContainer}
      on:scroll={handleScroll}
      use:followGrowth={() => followLatest}
    >
      <ChatMessagesPane
        currentChannel={channelId || ''}
        messageDomScope={`dm-conversation-${context}`}
        historyKey={historyPages ? historyKey : ''}
        searchInput=""
        {channelDisplayName}
        filteredMessages={filteredMessages}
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
        emptyStateSubtitle={isGroup ? $_('dmconv.group_empty', { values: { names: groupParticipants || $_('dm.this_group') } }) : $_('dmconv.messaging', { values: { name: channelDisplayName } })}
        emptyStateActionLabel={$_('dmconv.send_message')}
        canWrite={!sendGate}
        {channelPaneInTransition}
        {channelPaneOutTransition}
        formatTypingUsers={(users: string[]) => formatTypingUsers(users)}
        onSearchCurrentQueryInBrowser={() => {}}
        onToggleFullHistorySearchBackfill={() => {}}
        onReply={handleReply}
        onQuickMention={(message: Message) => chatComposer?.insertQuickMention(message.user)}
        onOpenSettings={() => {}}
        onFocusComposer={() => chatComposer?.focus()}
      />
    </div>
    {#if showJumpToLatest}
      <button type="button" class="dm-jump-latest" aria-label={missedMessages ? $_('messages.jump_latest_label', { values: { count: missedMessages } }) : $_('dmconv.jump_latest')} on:click={() => void scrollToLatest()}>
        {missedMessages ? $_('messages.jump_latest_new', { values: { count: missedMessages } }) : $_('dmconv.latest')}<Icon name="chevDown" size={16} />
      </button>
    {/if}
  </div>

  {#if showGroupSettings && isGroup && channel}
    <div class="dm-group-settings" aria-label={$_('dm.group_settings')}><GroupSettingsPanel {channel} /></div>
  {/if}

  {#if notesMounted && channelId}
    <div class="dm-shared-notes" class:hidden={!showNotes} aria-label={$_('shared_notes.aria_section')}><SharedConversationNotes {channelId} surface="center" /></div>
  {/if}

  <div class="dm-composer" class:hidden={showGroupSettings || showNotes} class:gated={Boolean(sendGate)} use:cornerBar={MESSAGE_BOX_ZONE}>
    {#if dmNotice === 'error' && e2eeError}
      <div class="w-notice dm-notice" role="alert" data-dm-notice="error">
        <Icon name="alert" size={16} />
        <p class="w-notice__title">{e2eeError.title}</p>
        <p class="w-notice__text">{e2eeError.text}</p>
        <div class="w-notice__actions">
          <button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('common.dismiss')} on:click={() => closeNotice('error')}><Icon name="x" size={16} /></button>
        </div>
      </div>
    {:else if dmNotice === 'direct'}
      <div class="w-notice w-notice--info dm-notice dm-direct-notice" role="status" data-dm-notice="direct">
        <Icon name="info" size={16} />
        <p class="w-notice__title">{$_('direct_dm.notice_title')}</p>
        <p class="w-notice__text">{$_('direct_dm.notice_text', { values: { name: channelDisplayName } })}</p>
        <div class="w-notice__actions">
          <button type="button" class="w-btn w-btn--sm" on:click={() => (directOpen = true)}>{$_('direct_dm.notice_action')}</button>
          <button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('common.dismiss')} on:click={() => closeNotice('direct')}><Icon name="x" size={16} /></button>
        </div>
      </div>
    {:else if channelId}
      <AlbumsAgreement {channelId} variant="notice" onOpenAlbums={() => openMediaAlbumsSurface(channelId)} />
    {/if}
    {#if !sendGate}
    {#key `${context}:${$currentUser?.dbUserId || $currentUser?.id || ''}:${channelId}`}
    <ChatComposer
      bind:this={chatComposer}
      isDMChannel={true}
      channelId={channelId}
      draftSurface={`dm-${context}`}
      {paymentButtonEnabled}
      encryptSend={e2eeEnabled}
      e2eeStatus={e2eeStatus}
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
  {#if channelId && showPins}<PinnedMessagesModal bind:isOpen={showPins} {channelId} {historyKey} name={channelDisplayName} />{/if}
  {#if channelId}
    {#key channelId}
      <ConversationPayment
        bind:this={paymentSheet}
        {channelId}
        label={isGroup ? channelDisplayName : $_('qrp.conv_with', { values: { name: channelDisplayName } })}
        kind={isGroup ? 'group' : 'dm'}
        onManageConnections={() => dispatch('openSettings', { paymentSurface: 'connections' })}
      />
    {/key}
  {/if}
  {#if directOpen && channelId && directPeerId !== null}
    <DirectDmDialog channelId={channelId} peerUserId={directPeerId} peerName={channelDisplayName} onClose={() => (directOpen = false)} />
  {/if}
</div>

<style>
  /* DM / group conversation on center stage (§7.23 DM row, §8.10). Roles, type tokens, kit. */
  .dm-conversation {
    position: relative;
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--w-bg);
    color: var(--w-text);
  }

  /* ---------- masthead: row A 56 + row B 40, one hairline at y = --w-mast ---------- */
  .dm-header {
    flex: none;
    display: grid;
    grid-template-rows: var(--w-head-a) var(--w-head-b);
    box-sizing: border-box;
    height: var(--w-mast);
    padding: 0 var(--w-gutter, 32px) 0 calc(var(--w-gutter, 32px) - 10px);
    border-bottom: var(--w-bw) solid var(--w-line);
    background: var(--w-bg);
  }
  .dm-header-a {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .dm-header-lead {
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    gap: 10px;
    min-width: 0;
    /* The seal chip's focus ring stays clear of the clip. */
    margin: -4px;
    padding: 4px;
    overflow: hidden;
  }
  .dm-header-back {
    flex: none;
  }
  .dm-header-lead :global(.dm-header-avatar),
  .dm-header-avatar {
    flex: none;
    box-sizing: border-box;
    width: 28px;
    height: 28px;
    border-radius: var(--w-avr);
    object-fit: cover;
  }
  .dm-header-avatar--stamp {
    display: grid;
    place-items: center;
    background: var(--disc, var(--w-raise));
    color: var(--on, var(--w-text));
    font: 600 calc(12px * var(--w-fs)) / 1 var(--w-serif);
  }
  .dm-header-avatar--group {
    display: grid;
    place-items: center;
    overflow: hidden;
  }
  .dm-header-name {
    flex: 0 1 auto;
    min-width: min(96px, 100%);
    margin: 0;
    overflow: hidden;
    color: var(--w-text);
    font: var(--w-t-title);
    letter-spacing: 0.005em;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .dm-header-lead :global(.dm-header-seal) {
    flex: none;
  }
  .dm-header-actions {
    display: flex;
    flex: none;
    align-items: center;
    gap: 4px;
    margin-inline-start: auto;
  }
  .dm-header-call {
    margin-inline-end: 4px;
  }

  .dm-header-b {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    min-width: 0;
    padding-left: 10px;
  }
  .dm-header-sub {
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    gap: 12px;
    min-width: 0;
    height: 28px;
    margin: 0;
    overflow: hidden;
    color: var(--w-mute);
    font: var(--w-t-small);
    white-space: nowrap;
  }
  .dm-header-kind {
    flex: none;
    color: var(--w-faint);
    font: var(--w-t-kicker);
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }
  .dm-header-detail {
    min-width: 0;
    overflow: hidden;
    color: var(--w-faint);
    font: var(--w-t-mono);
    text-overflow: ellipsis;
  }
  .dm-header-kind + .dm-header-detail {
    font: var(--w-t-small);
  }
  .dm-header-presence {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 6px;
  }
  .dm-header-presence-dot {
    width: 7px;
    height: 7px;
    border-radius: var(--w-avr);
    box-shadow: inset 0 0 0 1.5px var(--w-faint);
  }
  .dm-header-presence[data-presence='active'] .dm-header-presence-dot {
    background: var(--w-online);
    box-shadow: none;
  }
  .dm-header-presence[data-presence='away'] .dm-header-presence-dot {
    background: var(--w-warn);
    box-shadow: none;
  }
  .dm-header-presence[data-presence='busy'] .dm-header-presence-dot {
    background: var(--w-danger);
    box-shadow: none;
  }
  .dm-header-tools {
    display: flex;
    flex: none;
    align-items: center;
    gap: 6px;
    height: 28px;
  }
  .dm-header-tools :global(.dm-header-kept) {
    height: 28px;
    font: var(--w-t-caption);
    cursor: pointer;
  }
  .dm-header-tools :global(.w-btn[aria-pressed='true']) {
    background: var(--w-raise);
    color: var(--w-text);
  }
  .dm-header-encrypt :global(svg) {
    color: var(--w-seal);
  }
  .dm-header-wait {
    flex: none;
    margin: 0;
    padding: 8px var(--w-gutter, 32px);
    border-bottom: var(--w-bw) solid var(--w-line);
    color: var(--w-mute);
    font: var(--w-t-small);
  }

  /* Phones: one 52px bar (§8.12); the tools are in ⋯. */
  .dm-header--phone {
    display: flex;
    align-items: center;
    height: auto;
    min-height: 52px;
    padding: env(safe-area-inset-top, 0px) 4px 0 4px;
  }
  .dm-header--phone .dm-header-a {
    flex: 1 1 auto;
    min-height: 52px;
  }
  .dm-header--phone .dm-header-name {
    font: 600 calc(20px * var(--w-fs)) / calc(26px * var(--w-fs)) var(--w-serif);
  }
  .dm-header--phone .dm-header-back,
  .dm-header--phone :global(.dm-header-more) {
    width: 44px;
    height: 44px;
  }
  /* The name over the seal chip: side by side, a phone has no room for both, and the chip's words are never cut. */
  .dm-header--phone .dm-header-lead {
    display: grid;
    grid-template: auto auto / auto minmax(0, 1fr);
    align-content: center;
    gap: 0 8px;
  }
  .dm-header--phone .dm-header-lead :global(.dm-header-avatar) {
    grid-row: 1 / 3;
  }
  .dm-header--phone .dm-header-name,
  .dm-header--phone .dm-header-lead :global(.dm-header-seal) {
    grid-column: 2;
    justify-self: start;
    max-width: 100%;
  }

  /* Below a 640px stage the presence line gives way to the tools; the words stay in ⋯ on phones.
     Below 720px, Shared notes and Group settings keep their glyph and say their name to
     assistive tech only, so the lifetime and encryption words never have to shrink. */
  :global(:where(.dm-conversation[data-below~='640'])) .dm-header-sub {
    display: none;
  }
  :global(:where(.dm-conversation[data-below~='640'])) .dm-header-b {
    justify-content: flex-end;
  }

  :global(:where(.dm-conversation[data-below~='720'])) .dm-tool-label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  :global(:where(.dm-conversation[data-below~='720'])) .dm-notes-action,
  :global(:where(.dm-conversation[data-below~='720'])) .dm-group-action {
    width: 28px;
    padding: 0;
    justify-content: center;
  }

  /* ---------- stream ---------- */
  .dm-stream {
    position: relative;
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
  }
  .dm-messages {
    flex: 1 1 auto;
    min-height: 0;
    overflow-x: hidden;
    overflow-y: auto;
  }
  .dm-stream.hidden,
  .dm-composer.hidden,
  .dm-shared-notes.hidden {
    display: none;
  }
  .dm-group-settings,
  .dm-shared-notes {
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  .dm-jump-latest {
    position: absolute;
    right: var(--w-gutter, 32px);
    bottom: 12px;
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

  /* ---------- composer, or the row that says why sending is paused ---------- */
  .dm-composer {
    flex: none;
    min-width: 0;
  }
  /* The paused row stands in the 80px footer band with its top edge on the footer rule (D21),
     like the composer field it replaces; taller words grow it upward. */
  .dm-composer.gated {
    display: flex;
    flex-direction: column;
    justify-content: flex-start;
    box-sizing: border-box;
    min-height: var(--w-foot, 80px);
  }
  .dm-gate,
  .dm-notice,
  .dm-composer :global(.albums-agreement-notice) {
    margin: 0 var(--w-gutter, 32px) 12px;
  }
  .dm-notice,
  .dm-composer :global(.albums-agreement-notice) {
    margin-top: 8px;
  }
  .dm-gate {
    min-height: 52px;
  }
  /* The glyph is about who can read the conversation: the seal, never a warning colour. */
  .dm-gate > :global(svg:first-child) {
    color: var(--w-seal);
  }
  .dm-gate--failed > :global(svg:first-child) {
    color: var(--w-danger);
  }
  .dm-gate-detail {
    color: var(--w-faint);
  }
  /* A narrow stage puts the actions under the words instead of squeezing them. */
  :global(:where(.dm-conversation[data-below~='560'])) .dm-gate :global(.w-notice__actions) {
    grid-column: 2 / span 2;
    grid-row: auto;
    justify-self: start;
    margin-top: 8px;
  }
  :global(:where(.dm-conversation[data-below~='560'])) .dm-gate,
  :global(:where(.dm-conversation[data-below~='560'])) .dm-notice,
  :global(:where(.dm-conversation[data-below~='560'])) .dm-composer :global(.albums-agreement-notice) {
    margin-inline: 16px;
  }
  :global(:where(.dm-conversation[data-below~='560'])) .dm-jump-latest {
    right: 16px;
  }

  /* Touch and the phone shell: every target in the row reaches 44px. */
  @media (pointer: coarse) {
    .dm-gate :global(.w-btn),
    .dm-notice :global(.w-ibtn) {
      min-height: 44px;
    }
  }
  .phone .dm-gate :global(.w-btn) {
    height: 44px;
  }
  .phone .dm-notice :global(.w-ibtn) {
    width: 44px;
    height: 44px;
  }
</style>
