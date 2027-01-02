<script lang="ts">
	import { stopPropagation } from 'svelte/legacy';

	import { createEventDispatcher, onDestroy, onMount, tick, untrack } from 'svelte';
	import { composerDraftRealm, composerDrafts, type ComposerDraft } from '$lib/composerDraftState';
	import { editUnsent, intoOwnBox, lastWritten, unsentSince } from '$lib/unsentActions';
	import { sendComposerBatch } from '$lib/composerSendBatch';
	import { captureDraft, settleComposerEdit, settleComposerExtra, settleComposerText, settleComposerUpload } from '$lib/composerSendSettlement';
	import { captureGroupAccess } from '$lib/groupAccess';
	import { get } from 'svelte/store';
	import { channelMessages, channels, currentChannel, currentUser, editMessage, emojis, getDMOtherUser, sendMessage, sendTyping, userLookup, type Emoji, type Message, type MessageEntity, type User } from '$lib/socket';
	import { isOwnMessage } from '$lib/userLookupStore';
	import { _ } from '$lib/i18n';
	import { isMobile } from '$lib/layoutStoreStates';
	import { channelCallPanelOpen, isInCall } from '$lib/callingStateStores';
	import { showToast, toast, type ToastHandle } from '$lib/toast';
	import { pasteTable } from '$lib/tablePaste';
	import { appendHandoffText, composerHandoff, dismissComposerHandoff, ownBox, takeComposerHandoff } from '$lib/composerHandoff';
import { addQuickReactionCustomEmojiId } from '$lib/quickReactions';
import type { MediaAlbum } from '$lib/api';
	import { readSettingsCommand, settingsCommandIsComplete } from '$lib/commands/settingsCommands';
	import { explainSettingsCommand, runSettingsCommand } from '$lib/commands/settingsCommandRun';
	import { CommandRefusal, readRoomLine, type RoomLine } from '$lib/commands/roomCommands';
	import { isForWabi } from '$lib/commands/forWabi';
	import { prepareRoomCommand } from '$lib/commands/roomCommandRun';
	import { expandInputWithChatAlias, isLoneAlias } from '$lib/chatEnhancements';
	import { filterOutgoing } from '$lib/outgoingFilter';
	import { getAuthToken } from '$lib/authSession';
	import { getServerUrl } from '$lib/serverUrl';
	import { composerEnhancementSettingsStore, splitMessageForSending } from '$lib/composerEnhancements';
	import { wholePlaces } from '$lib/hiddenWords';
	import { gifCaptionerSettingsStore } from '$lib/gifCaptionerSettings';
	import { previewUnicodeEmojiConversion, unicodeEmojiSettingsStore } from '$lib/unicodeEmojis';
	import { emoteToken, scanShortcodes } from '$lib/emojiShortcodes';
	import { loadPlaceRegistry, rebaseMessageEntitiesForText, reconcileMessageEntities, splitEntitiesForChunks } from '$lib/placeRegistry';
	import AudioRecorder from '../AudioRecorder.svelte';
	import { recordingEnding } from '../audioRecorderEngine';
	import CameraCapture from '../CameraCapture.svelte';
	import EditReplyStatus from './EditReplyStatus.svelte';
	import { buildDefaultUploadAlbumName, buildPreviewEntries, enforcePreviewBudget, formatFileMb, getMediaAlbumScope, isAlbumEligibleFile, revokePreviewUrl } from './fileHandlers';
	import FileUploadPreview from './FileUploadPreview.svelte';
	import TextSuggestions from '../TextSuggestions.svelte';
	import { chatProviders, privateChatProviders, proseProviders, type Completion } from '$lib/suggestions/providers';
	import { isForABot, loadBotCommands, type BotCommand } from '$lib/botCommands';
	import { placeComposerPicker } from '$lib/suggestions/placement';
	import { applyMentionToInput } from './mentionSuggestions';
	import { checkSendBurst, detectMessageKind, processOutgoingText } from './messageSend';
	import { outgoingWords } from './outgoingWords';
	import { notPosted, orchestrateUpload } from './uploadOrchestrator';
	import { albumIsGone, NoAlbumHereError, uploadFailureText } from './uploadFailure';
	import { NotSent } from '$lib/privacy/photoPlace';
	import { createArrivalRun } from '$lib/uploadArrival/run';
	import { mayGetSmallCopy } from './smallCopy';
	import { makeFlowIn } from '$lib/flow/make';
	import { openPollMaker } from '$lib/polls/make';
	import { readPollCommand } from '$lib/polls/block';
	import { canReactToMessages } from '$lib/messagePermissions';
	import { sharedIntoRoom, takeSharedIntoRoom, type SharedIntoRoom } from '$lib/share/sharedIntoRoom';
	import { isAndroidApp, pickAndroidMedia } from '$lib/share/androidShare';
	import VideoCompressionController from './VideoCompressionController.svelte';
	import type { FilePreview } from './fileHandlers';
	import type { E2eeRoomStatus } from '$lib/e2ee';
	import Icon from '../ui/Icon.svelte';
	import Menu from '../ui/Menu.svelte';
	import Tooltip from '../ui/Tooltip.svelte';
	import PrivacyBadge from '../PrivacyBadge.svelte';
	import { directFileRow, pickDirectFiles } from '$lib/directFileSend';
	import type { MenuEntry } from '../context-menu/ContextMenu.svelte';
	import { stageAiNotice, stagePrivacySummary } from './ChatHeader.svelte';
	import { cachedE2eeStatus, refreshE2eeStatus } from '$lib/dm/dmE2eeState';
	import { isPrivateConversationType, privacyStateFor, type PrivacyPolicy } from '$lib/privacy/privacyState';
	import { userHasModeratorTools } from '$lib/moderationDeleteMode';
	import { askPaymentAccess } from '$lib/payments/paymentAccessStore';
	import { currentSavedServer } from '$lib/savedServers';
	import { getSocket } from '$lib/socket';
	import { hopIn } from '$lib/meetings/join';
	import { composerAiSpaceWords, composerChannelType, composerFieldLabel, composerNoFiles, composerPostingBlocked, composerPrivacyInput, composerReadsRoomStatus, composerRetention, composerRoomFact, holdComposerColophon, rowsWithoutFiles } from './composerPrivacy';
	import { watchComposerRoomStatus, type RoomStatusSocket, type RoomStatusWatch } from './composerRoomStatus';
	import { cornerBar, MESSAGE_BOX_ZONE } from '$lib/callShell';
	import { followStreamBottom, streamScrollerFor, streamScrollbarInset } from './composerGeometry';

	interface Props {
		isDMChannel?: boolean;
		channelId?: string | null;
		/** The room's kind ('text', 'dm', 'group', …); null while it is unknown. Omitted: read from the channel store. */
		channelType?: string | null;
		draftSurface?: string;
		paymentButtonEnabled?: boolean;
		/** The host knows the room will encrypt (display only: the send path asks the server's room status itself). */
		encryptSend?: boolean;
		/** The DM/group E2EE room status the host already holds. Omitted: the composer reads it for DMs and groups. */
		e2eeStatus?: E2eeRoomStatus | null;
		/** Retention for the colophon chip. Omitted: the masthead's privacy summary for this channel. */
		retention?: PrivacyPolicy | string | null;
		/** The privacy popover's Room fact. Omitted: "#general · Common Ground" or the conversation's name. */
		roomLabel?: string | null;
		/** The colophon under the field (privacy state, retention chip, newline hint). */
		showColophon?: boolean;
		replyingTo?: Message | null;
		isTextareaFocused?: boolean;
		onOpenPaymentSheet: (prefill?: { amountInput?: string; description?: string; customerRef?: string }) => void;
		/** Null where a room has no meetings: a private chat, or an older server. */
		onMakeMeeting?: (() => void) | null;
		/** For whoever may read meetings but not make one; the others find it in the form. */
		onEarlierMeetings?: (() => void) | null;
		/** The voice room one press away. Null: there is none, or you are in it. */
		hopInto?: { id: string; name: string } | null;
	}

	let {
		isDMChannel = false,
		encryptSend = false,
		e2eeStatus,
		channelType,
		retention,
		roomLabel,
		showColophon = true,
		channelId = null,
		draftSurface = 'channel',
		paymentButtonEnabled = false,
		replyingTo = $bindable(null),
		isTextareaFocused = $bindable(false),
		onOpenPaymentSheet,
		onMakeMeeting = null,
		onEarlierMeetings = null,
		hopInto = null
	}: Props = $props();

	const dispatch = createEventDispatcher();
	type SendChatMessage = (
		channelId: string,
		text: string,
		type: string,
		opts?: Record<string, unknown>,
		how?: { filesStillHere?: boolean }
	) => void | Promise<{ ok: boolean; reason?: string; told?: boolean } | void>;
	const sendChatMessage = sendMessage as unknown as SendChatMessage;

	// Chat keys the composer by identity/channel. Capture ownership once; never
	// let a later channel selection redirect an upload or a split message.
	const draftChannel = untrack(() => channelId || get(currentChannel));
	const draftOwner = composerDrafts.open(draftChannel, captureGroupAccess(draftChannel), untrack(() => draftSurface));
	const box = ownBox();
	const takeBack = intoOwnBox();
	const restoredDraft = draftOwner.initial;
	let mounted = true;
	let isSending = $state(draftOwner.isSending());
	/** A command or an edit is on its way. After a moment the field says that it waits. */
	let commandBusy = $state(false);
	let commandSlow = $state(false);
	$effect(() => {
		if (!commandBusy) return;
		const timer = setTimeout(() => (commandSlow = true), 600);
		return () => { clearTimeout(timer); commandSlow = false; };
	});
	const operationCurrent = () => mounted && draftOwner.current();
	let messageInput = $state(restoredDraft?.text || '');
	let gifCaptionInput = $state(restoredDraft?.gifCaption || '');
	let editingMessage: Message | null = $state(restoredDraft?.editing || null);
	let textareaElement: HTMLTextAreaElement = $state();
	let fileInput: HTMLInputElement = $state();
	let mediaInput: HTMLInputElement = $state();
	let directInput: HTMLInputElement = $state();
	let typingTimeout: number;
	let lastTypingEmit = 0;
	let showEmojiPicker = $state(false);
	let emojiPickerButton: HTMLButtonElement = $state();
	let emojiPickerContainer: HTMLElement | null = $state(null);
	let EmojiPickerComponent: typeof import('../EmojiPicker.svelte').default | null = $state(null);
	let emojiPickerLoadFailed = $state(false);
	let emojiPickerLoadPromise: Promise<void> | null = null;
	let showMediaMenu = $state(false);
	let composerRoot: HTMLElement | null = $state(null);
	/** On a phone an open call lies over the whole stage. The box waits under it: its words, its files and what is
	 * going up go on. The side sheet lies above the call, so a box in there stays. */
	const underCall = $derived($isMobile && $isInCall && $channelCallPanelOpen && draftSurface !== 'panel' && draftSurface !== 'dm-right');
	// Out of sight, the field lets go of the cursor, or the phone's keyboard stays open over the call. So would its menu, which is drawn above everything.
	$effect(() => {
		if (!underCall) return;
		showMediaMenu = showEmojiPicker = false;
		if (composerRoot?.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
	});
	/** The stream scroller's scrollbar width, added to the field's right margin. */
	let streamScrollbar = $state(0);
	let suggestions = $state<TextSuggestions>();
	/** The arrows were used on the list, so Enter means the marked row and not the typed line. */
	let commandRowMarked = false;
	let composerEntities: MessageEntity[] = $state(restoredDraft?.entities || []);
	let previousComposerInput = restoredDraft?.text || '';
	let selectedFiles: File[] = $state(restoredDraft?.files || []);
	let filePreviews: FilePreview[] = $state(buildPreviewEntries(restoredDraft?.files || []));
	let markAsSpoiler = $state(restoredDraft?.spoiler || false);
	let createAlbumFromUpload = $state(restoredDraft?.createAlbum || false);
	let uploadAlbumName = $state(restoredDraft?.albumName || '');
	/** The album the upload goes into. Null for a new one. */
	let uploadAlbum: ComposerDraft['album'] = $state(restoredDraft?.album || null);
	let uploadAlbums: Pick<MediaAlbum, 'id' | 'name'>[] = $state(restoredDraft?.album ? [restoredDraft.album] : []);
	let isUploading = $state(false);
	/** Of the selected files, the ones that are going up. The card shows the others. */
	let goingUp: File[] = $state.raw([]);
	/** The words on their way with them, for as long as they stand in the field. What is typed behind them stays there. */
	let goingWords: string | null = $state(null);
	$effect(() => { if (goingWords !== null && !messageInput.startsWith(goingWords)) goingWords = null; });
	let uploadProgress = $state(0);
	let uploadStatusLabel = $state('');
	// Stop is offered while the bytes are still going up. It cancels the request in flight, posts
	// nothing and leaves the files selected; uploading them again continues a server-readable upload
	// from the bytes the server already holds (uploadResumable keeps its resume hint).
	let uploadStop: AbortController | null = null;
	let uploadStopState: 'none' | 'ready' | 'stopping' = $state('none');
	/** Why the last try did not get through. It goes when they send the files again. */
	let uploadNotice: ToastHandle | null = null;
	// The pictures that arrive while they upload (lib/uploadArrival). It is told what
	// happens and never waited for; when it has nothing to show, the bar below is all there is.
	const arrival = createArrivalRun();
	let sendingBox: HTMLElement | null = $state(null);
	$effect(() => { if (filePreviews.length > 0) untrack(() => { arrival.warm(); if (!isUploading) arrival.drop(); }); });
	let showCameraCapture = $state(false);
	let showAudioRecorder = $state(false);
	let manualSendTimestamps: number[] = [];
	let sendCooldownUntil = $state(0);
	let sendCooldownMessage = $state('');
	let sendCooldownTimer: ReturnType<typeof setTimeout> | null = null;
	let videoCompressionController: VideoCompressionController = $state();
	let unicodeComposerPreview = $state('');
	let unicodeComposerPreviewTokens = $state(0);
	let unicodeGifCaptionPreview = $state('');
	let unicodeGifCaptionPreviewTokens = $state(0);

	const TYPING_THROTTLE_MS = 300;
	const SEND_BURST_WINDOW_MS = 2500;
	const SEND_BURST_LIMIT = 5;
	const SEND_BURST_COOLDOWN_MS = 3000;
	/** The field grows upward to at most 40% of the stage (§7.20); never less than this. */
	const COMPOSER_MIN_MAX_HEIGHT = 160;
	const SEND_COOLDOWN_WORDS = $_('chat_composer.send_cooldown');
	const MAX_UPLOAD_FILE_BYTES = 1024 * 1024 * 1024;
	const MAX_GIF_CAPTION_LENGTH = 280;
	const MAX_FILE_PREVIEW_IMAGES = 8;

	let composerSettings = $derived($composerEnhancementSettingsStore);
	let composerSpellcheckEnabled = $derived(composerSettings.spellcheckEnabled);
	let composerCharCounterEnabled = $derived(composerSettings.charCounterEnabled);
	let splitLargeMessagesEnabled = $derived(composerSettings.splitLargeMessagesEnabled);
	let splitLargeMessagesChunkSize = $derived(composerSettings.splitLargeMessagesChunkSize);
	// Long-form text can be sent intact when splitting is off; Reader owns the display after 2,000 chars.
	let composerInputMaxLength = $derived(composerSettings.splitLargeMessagesInputMaxLength);
	let gifCaptionerEnabled = $derived($gifCaptionerSettingsStore.enabled);
	let gifCaptionerDedicatedCaptionFieldEnabled = $derived($gifCaptionerSettingsStore.dedicatedCaptionFieldEnabled);
	let unicodeEmojisEnabled = $derived($unicodeEmojiSettingsStore.enabled);
	let composerCharCount = $derived(messageInput.length);
	let composerCharCounterVisible = $derived(composerInputMaxLength > 0 && composerCharCount / composerInputMaxLength >= 0.7);
	let effectiveChannel = $derived(channelId || $currentChannel);
	// A spoiler channel forces every outgoing message to be a spoiler, and
	// the per-message spoiler checkbox is locked on so users can't opt out.
	let channelForceSpoiler = $derived($channels.find((ch) => ch.id === effectiveChannel)?.forceSpoiler || false);
	$effect(() => {
		if (channelForceSpoiler) markAsSpoiler = true;
	});

	// ---- the room this field writes into: its name and who can read it (§7.20, §9.2)
	const roomChannel = $derived($channels.find((ch) => ch.id === effectiveChannel) ?? null);
	const roomType = $derived(composerChannelType(channelType, roomChannel?.type, isDMChannel));
	const inConversation = $derived(isPrivateConversationType(roomType));
	/** What the bots here can be told. Asked for anew with every "/" that begins a line; a private chat has none. */
	let botCommands = $state.raw<BotCommand[]>([]);
	const beginsCommand = $derived(messageInput.startsWith('/') && !inConversation);
	$effect(() => {
		if (!beginsCommand || !draftChannel) return;
		void loadBotCommands(getServerUrl(), draftChannel).then((found) => { if (found && operationCurrent()) botCommands = found; });
	});
	/** An Announcement channel for somebody who is not staff: a sentence instead of the field. */
	const postingBlocked = $derived(composerPostingBlocked(roomType, $currentUser?.highestRole));
	const noFiles = $derived(composerNoFiles($currentUser, roomType, roomChannel?.autoDeleteAfter));
	/** Says why no file goes out from here; false where one may. */
	function refusesFiles(): boolean {
		if (noFiles) toast($_(noFiles), { tone: 'warning' });
		return noFiles !== null;
	}
	const roomName = $derived.by(() => {
		if (!roomChannel) return null;
		if (roomChannel.type === 'dm') return getDMOtherUser(roomChannel, $currentUser, $userLookup)?.username || roomChannel.name || null;
		return roomChannel.name || null;
	});
	const fieldLabel = $derived(composerFieldLabel((key, options) => $_(key, options), { name: roomName, conversation: inConversation }));
	const roomFact = $derived(roomLabel !== undefined ? roomLabel : composerRoomFact({ name: roomName, conversation: inConversation, community: $currentSavedServer?.effectiveName }));
	// A DM or group opened in the channel stream has no host holding its E2EE status: read it
	// here, for the colophon only, and keep it fresh (composerRoomStatus: the shared cache, a
	// 5 s poll while pending, room and policy updates, a rebound socket, window and field focus,
	// after a send). A failed request leaves it on "Checking privacy…", never a guess.
	const hostGaveStatus = $derived(e2eeStatus !== undefined);
	let ownStatus = $state<E2eeRoomStatus | null>(null);
	let roomStatusWatch: RoomStatusWatch | null = null;
	$effect(() => {
		const id = effectiveChannel;
		if (!id || !composerReadsRoomStatus(roomType, hostGaveStatus)) {
			ownStatus = null;
			return;
		}
		ownStatus = null;
		const watch = untrack(() => watchComposerRoomStatus<E2eeRoomStatus>({
			channelId: id,
			refresh: refreshE2eeStatus,
			cached: cachedE2eeStatus,
			socket: () => getSocket() as unknown as RoomStatusSocket | null,
			onStatus: (status) => { ownStatus = status; },
			focusTarget: typeof window !== 'undefined' ? window : null
		}));
		roomStatusWatch = watch;
		return () => {
			watch.dispose();
			if (roomStatusWatch === watch) roomStatusWatch = null;
		};
	});
	/** Ask the room again before the member writes and after a send (no-op once it is settled). */
	function recheckRoomPrivacy(): void {
		roomStatusWatch?.refresh();
	}
	const waitingPreviews = $derived(filePreviews.filter(({ file }) => !goingUp.includes(file)));
	const waitingFiles = $derived(waitingPreviews.map(({ file }) => file));
	const privacyInput = $derived(composerPrivacyInput({ channelType: roomType, encryptSend, hostStatus: e2eeStatus, ownStatus, hostGaveStatus }));
	// Previews tell the server operator something about photos in an encrypted conversation: said before they are sent.
	const photoPreviewNotice = $derived(privacyStateFor(privacyInput) === 'experimental-encryption' && waitingFiles.some(mayGetSmallCopy));
	// A DM or group in the channel stream: on desktop the masthead's seal chip already says how
	// long it is kept (ChatHeader), so the colophon does not say it again.
	const mastheadSaysRetention = $derived(inConversation && !hostGaveStatus && !$isMobile);
	const keptSource = $derived(composerRetention(retention, $stagePrivacySummary, effectiveChannel, { mastheadSaysIt: mastheadSaysRetention, room: roomChannel }));
	const aiSpaceWords = $derived(composerAiSpaceWords($stageAiNotice, effectiveChannel));
	// While this colophon is on screen it says the channel's retention, so the masthead does not.
	$effect(() => {
		const id = effectiveChannel;
		if (!showColophon || !id) return;
		return holdComposerColophon(id);
	});
	// "Shift Enter for a new line" only while the field is focused and empty (§7.20).
	const composerUid = $props.id();
	const hintId = `composer-hint-${composerUid}`;
	const newlineHintShown = $derived(isTextareaFocused && messageInput.length === 0);
	const sendReady = $derived((selectedFiles.length > 0 || Boolean(messageInput.trim())) && !isUploading && !isSending && !commandBusy && sendCooldownUntil <= Date.now());
	// With files selected the send key is the one way to send them, so it is named for what it
	// will do ("Upload 3 files") instead of the message it would otherwise send. An edit goes first.
	const sendLabel = $derived(editingMessage && messageInput.trim() ? $_('common.save') : selectedFiles.length === 1 ? $_('chat.upload.upload_files_one', { values: { count: 1 } }) : selectedFiles.length > 1 ? $_('chat.upload.upload_files_many', { values: { count: selectedFiles.length } }) : $_('chat.compose.send_message'));
	const canCapture = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
	// Whether this account may ask for money is asked for when somebody goes for the menu, not while a chat
	// opens. An open menu keeps its rows: an answer that comes late counts from the next time.
	let offersPayment = $state(false);
	$effect(() => { if (!showMediaMenu) offersPayment = paymentButtonEnabled; });
	function askAboutPayments(): void {
		if (!paymentButtonEnabled && $currentUser?.dbUserId) void askPaymentAccess();
	}
	const attachItems = $derived.by<MenuEntry[]>(() => {
		const items: MenuEntry[] = [{ id: 'file', label: $_('chat.compose.upload_file'), icon: 'upload', onSelect: () => fileInput?.click() }];
		if (roomChannel?.type === 'dm') items.push(...$directFileRow(getDMOtherUser(roomChannel, $currentUser, $userLookup), (person) => pickDirectFiles(person, { input: directInput, room: draftChannel, privacy: () => privacyStateFor(privacyInput), upload: addPickedFiles })));
		// On a phone, pictures and videos first, in the phone's own picker: a grid, several at once, no permission.
		if ($isMobile) items.unshift({ id: 'gallery', label: $_('chat.compose.photos_videos'), icon: 'image', onSelect: () => void openGallery() });
		if (canCapture) {
			items.push({ id: 'photo', label: $_('chat.compose.take_photo'), icon: 'image', onSelect: () => { showCameraCapture = true; } });
			items.push({ id: 'audio', label: $_('chat.compose.record_audio'), icon: 'mic', onSelect: () => { showAudioRecorder = true; } });
		}
		if (hopInto) { const { id, name } = hopInto; items.push({ id: 'hop-in', label: $_('meet.hop_in'), hint: name, icon: 'voice', onSelect: () => void hopIn(id) }); }
		if (onMakeMeeting) items.push({ id: 'meeting', label: $_('meet.make'), icon: 'calendar', onSelect: () => onMakeMeeting() });
		else if (onEarlierMeetings) items.push({ id: 'earlier-meetings', label: $_('meet.earlier'), icon: 'calendar', onSelect: () => onEarlierMeetings() });
		// Phones have no emoji key in the field (the keyboard has emoji); the picker's GIFs stay here.
		// Opened after the click that chose it, so the outside-click close does not catch that click.
		if ($isMobile) items.push({ id: 'emoji', label: $_('chat.compose.add_emoji'), icon: 'smile', onSelect: () => { setTimeout(openEmojiPicker, 0); } });
		if (!editingMessage) items.push({ id: 'flow', label: $_('flow.map'), icon: 'flow', onSelect: addFlowMap });
		if (!editingMessage && canReactToMessages($currentUser, roomChannel)) items.push({ id: 'poll', label: $_('poll.new'), icon: 'poll', onSelect: () => void addPoll() });
		if (offersPayment) {
			items.push({ id: 'payment-sep', type: 'separator' });
			items.push({ id: 'payment', label: $_('chat_composer.create_payment_request'), icon: 'transfers', onSelect: () => onOpenPaymentSheet() });
		}
		return items;
	});
	const attachRows = $derived(noFiles ? rowsWithoutFiles(attachItems) : attachItems);
	function openEmojiPicker(): void {
		showEmojiPicker = true;
		showMediaMenu = false;
		ensureEmojiPickerLoaded();
	}
	function addFlowMap(): void { makeFlowIn(textareaElement, (text) => { messageInput = text; syncComposerEntities(); }); }
	/** From the menu, or from `/poll Where do we eat?`. Those words stay in the field until the form is there, and when somebody wrote on meanwhile. */
	async function addPoll(question = '', typedAs = ''): Promise<void> {
		if (!canReactToMessages($currentUser, roomChannel)) { showToast($_('poll.live_no'), 'info'); return; }
		const replyTo = replyingTo?.id;
		const opened = await openPollMaker({ channelId: effectiveChannel, replyTo, question, onsent: () => { if (replyTo && replyingTo?.id === replyTo) cancelReply(); } });
		// The form has the focus now, and keeps it.
		if (opened && typedAs && messageInput === typedAs && operationCurrent()) clearAfterSend(false);
	}
	let composerCharCounterWarn = $derived(composerInputMaxLength > 0 && composerCharCount / composerInputMaxLength >= 0.9);
	let gifCaptionDraftLength = $derived(gifCaptionInput.trim().length);
	let gifCaptionDraftWarn = $derived(gifCaptionDraftLength > 0 && gifCaptionDraftLength / MAX_GIF_CAPTION_LENGTH >= 0.9);
	// Albums are server-readable: a conversation with encryption on, or waiting for it, gets none from here.
	const albumsKept = $derived(['experimental-encryption', 'encryption-pending'].includes(privacyStateFor(privacyInput)));
	let albumEligibleSelection = $derived(!albumsKept && waitingFiles.length > 1 && waitingFiles.every(isAlbumEligibleFile));
	// Each of the two has another name for their private chat. Both names together say the same to both.
	const albumRoom = $derived(roomType === 'dm' ? [$currentUser?.username, roomName].filter(Boolean).join(', ') : roomName ?? '');
	const nameForAlbum = (typed: string, covered: boolean) => buildDefaultUploadAlbumName(albumRoom, expandInputWithChatAlias(typed), covered);
	const suggestedAlbumName = $derived(albumEligibleSelection ? nameForAlbum(messageInput, markAsSpoiler) : '');
	let suggestedBefore = '';
	// The name follows the words and the cover until somebody changes it.
	$effect(() => { if (isUploading) return; const next = suggestedAlbumName; untrack(() => { if (createAlbumFromUpload && uploadAlbumName === suggestedBefore) uploadAlbumName = next; }); suggestedBefore = next; });
	// The choice goes when the card is empty. A file that fits no album, such as a recording that did not get through,
	// only hides it: without that file it is back.
	$effect(() => { if (createAlbumFromUpload && !isUploading && (albumsKept || !waitingFiles.length)) noAlbum(); });
	function noAlbum(): void { createAlbumFromUpload = false; uploadAlbumName = ''; uploadAlbum = null; }
	$effect(() => { const p = previewUnicodeEmojiConversion(messageInput, $emojis as unknown as Emoji[]); unicodeComposerPreview = p.convertedText; unicodeComposerPreviewTokens = p.convertedTokens; });
	$effect(() => { const p = previewUnicodeEmojiConversion(gifCaptionInput, $emojis as unknown as Emoji[]); unicodeGifCaptionPreview = p.convertedText; unicodeGifCaptionPreviewTokens = p.convertedTokens; });

	function snapshotDraft(): ComposerDraft {
		// Svelte's snapshot structured-clones Files. Keep these immutable browser
		// objects by reference so a send can identify exactly which selection it
		// consumed across snapshots/remounts (and retain compression metadata).
		return { ...$state.snapshot({ text: messageInput, gifCaption: gifCaptionInput, entities: composerEntities,
			spoiler: markAsSpoiler, createAlbum: createAlbumFromUpload,
			albumName: uploadAlbumName, album: uploadAlbum, reply: replyingTo, editing: editingMessage }), files: [...selectedFiles] };
	}
	function applySettledDraft(next: ComposerDraft): void {
		if (selectedFiles.length !== next.files.length || selectedFiles.some((file, i) => file !== next.files[i])) {
			const before = filePreviews;
			for (const { file, preview } of before) if (!next.files.includes(file)) { revokePreviewUrl(preview); videoCompressionController?.deleteCompressionMetadata(file); }
			selectedFiles = next.files;
			filePreviews = next.files.map((file) => before.find((entry) => entry.file === file) ?? buildPreviewEntries([file])[0]);
		}
		messageInput = next.text; gifCaptionInput = next.gifCaption; composerEntities = next.entities;
		previousComposerInput = next.text; replyingTo = next.reply; markAsSpoiler = next.spoiler;
		createAlbumFromUpload = next.createAlbum; uploadAlbumName = next.albumName; uploadAlbum = next.album;
		if (next.editing?.id !== editingMessage?.id) editingMessage = next.editing;
	}

	export function focus(): void { textareaElement?.focus(); }
	/** Only its id when it is too far back to be loaded here. */
	const messageOf = (id: string): Message => (get(channelMessages)[effectiveChannel] ?? []).find((message: Message) => message.id === id) ?? { id } as Message;
	// "Discuss in chat" of a document: its reference goes into the box of that room, and is not sent.
	$effect(() => {
		const waiting = $composerHandoff;
		if (!waiting || waiting.channelId !== effectiveChannel || (waiting.box && waiting.box !== box) || postingBlocked || editingMessage) return;
		untrack(() => {
			const next = appendHandoffText(messageInput, waiting.text, composerInputMaxLength ?? 0);
			const { replyTo, entities = [], isSpoiler } = waiting.returned ?? {};
			// What stands here answers another message, or only one of the two is an answer. Together, one would go to the wrong place.
			const elsewhere = Boolean(waiting.returned && replyingTo?.id !== replyTo && (messageInput.trim() || selectedFiles.length));
			if (next === null || elsewhere) { dismissComposerHandoff(waiting.id); if (!waiting.returned) showToast($_('chat_composer.reference_too_long'), 'error'); return; }
			if (takeComposerHandoff(waiting.id, effectiveChannel) === null) return;
			const at = next.length - waiting.text.length;
			composerEntities = [...reconcileMessageEntities(messageInput, next, composerEntities), ...entities.map(entity => ({ ...entity, start: entity.start + at, end: entity.end + at }))];
			messageInput = next; previousComposerInput = next;
			if (waiting.returned && replyingTo?.id !== replyTo) replyingTo = replyTo ? messageOf(replyTo) : null;
			if (isSpoiler) markAsSpoiler = true;
			textareaElement?.focus();
		});
	});
	// Files are sent with the send key or Enter, so staging them puts the cursor in the field: a
	// caption can be typed and Enter sends. Not on phones, where focus would raise the keyboard.
	export async function receiveFiles(files: File[], mode: 'replace' | 'append'): Promise<void> { if (postingBlocked || refusesFiles()) return; const prepared = await prepareIncomingFiles(files); if (!operationCurrent() || prepared.length === 0) return; applySelectedFiles(prepared, mode); if (!$isMobile) textareaElement?.focus(); }
	export function insertQuickMention(username: string): void { if (postingBlocked) return; const token = `@${username}`; const needsSpace = messageInput.length > 0 && !/\s$/.test(messageInput); const next = needsSpace ? `${messageInput} ${token} ` : `${token} `; composerEntities = reconcileMessageEntities(messageInput, next, composerEntities); messageInput = next; previousComposerInput = messageInput; suggestions?.close(); textareaElement?.focus(); }
	export function startEditingLastMessage(): void { if (postingBlocked) return; const messages = $channelMessages[effectiveChannel] || []; // A message carries the author's socket id or "user-<dbId>" (history loaded after a channel switch uses the latter), so use the same test the message list does.
		const last = lastWritten(effectiveChannel, messages.filter((m: Message) => isOwnMessage(m, $currentUser)), takeBack); if (last?.edit) last.edit(); else if (last) { editingMessage = last.row; messageInput = last.row.text; composerEntities = []; previousComposerInput = messageInput; } }
	function syncComposerEntities() { composerEntities = reconcileMessageEntities(previousComposerInput, messageInput, composerEntities); previousComposerInput = messageInput; }
	function resetComposerEntityState() { composerEntities = []; previousComposerInput = messageInput; }
	function resolveOutgoingPlaceEntities(text: string): MessageEntity[] { if (!composerEntities.length || !text) return []; return rebaseMessageEntitiesForText(text, composerEntities); }
	function composerMaxHeight(): number {
		const stage = textareaElement?.closest('.chat-container, .dm-conversation, .right-panel') as HTMLElement | null;
		const height = stage?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 0);
		// 40% of the stage for the whole field; the textarea is the field less its 12px padding.
		return Math.max(COMPOSER_MIN_MAX_HEIGHT, Math.floor(height * 0.4) - 12);
	}
	function autoResizeTextarea() { if (!textareaElement) return; textareaElement.style.height = 'auto'; textareaElement.style.height = `${Math.min(textareaElement.scrollHeight, composerMaxHeight())}px`; }
	function handleInput() { autoResizeTextarea(); const now = Date.now(); if (now - lastTypingEmit >= TYPING_THROTTLE_MS) { sendTyping(true, effectiveChannel); lastTypingEmit = now; } if (typingTimeout) clearTimeout(typingTimeout); typingTimeout = setTimeout(() => sendTyping(false, effectiveChannel), 1000) as unknown as number; }
	function handleInputChange() {
		if (!textareaElement) return;
		messageInput = textareaElement.value;
		syncComposerEntities();
		// Apply only the completed names, from right to left, so offsets (including
		// emoji represented by two UTF-16 units) still refer to the original draft.
		const { edits } = scanShortcodes(messageInput);
		if (edits.length) {
			let caret = textareaElement.selectionStart;
			for (const { start, end, emoji } of edits.reverse()) {
				const next = messageInput.slice(0, start) + emoji + messageInput.slice(end);
				composerEntities = reconcileMessageEntities(messageInput, next, composerEntities);
				if (caret >= end) caret += emoji.length - (end - start);
				else if (caret > start) caret = start + emoji.length;
				messageInput = next;
			}
			previousComposerInput = messageInput;
			textareaElement.value = messageInput;
			textareaElement.setSelectionRange(caret, caret);
		}
		commandRowMarked = false;
		suggestions?.update();
	}

	function insertSuggestion(start: number, end: number, text: string, item?: Completion) {
		if (!textareaElement || !operationCurrent()) return;
		let caret = start + text.length;
		if (item?.mention) {
			const applied = applyMentionToInput(messageInput, composerEntities, item.mention, start, end);
			messageInput = applied.input;
			composerEntities = applied.entities;
			caret = applied.cursor;
		} else {
			messageInput = messageInput.slice(0, start) + text + messageInput.slice(end);
			syncComposerEntities();
		}
		previousComposerInput = messageInput;
		textareaElement.value = messageInput;
		textareaElement.setSelectionRange(caret, caret);
		commandRowMarked = false;
		if (item?.runs) void handleSubmit();
	}
	function handleKeyDown(e: KeyboardEvent) {
		if (messageInput.startsWith('/') && !e.isComposing && e.keyCode !== 229) {
			if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(e.key)) commandRowMarked = true;
			else if (e.key === 'Enter' && !e.shiftKey && !commandRowMarked && (settingsCommandIsComplete(messageInput) || isLoneAlias(messageInput))) { e.preventDefault(); void handleSubmit(); return; }
		}
		if (e.isComposing || e.keyCode === 229 || e.defaultPrevented || suggestions?.handleKey(e)) return;
		if (e.key === 'ArrowUp' && !messageInput.trim() && !editingMessage) { e.preventDefault(); startEditingLastMessage(); }
		else if (e.key === 'Escape') { e.preventDefault(); if (editingMessage) cancelEdit(); }
		else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSubmit(); }
	}
	async function handlePaste(e: ClipboardEvent) {
		// First: Excel puts a picture of the cells beside them.
		if (pasteTable(e)) return;
		const items = e.clipboardData?.items;
		if (!items) return;
		const files: File[] = [];
		for (let i = 0; i < items.length; i++) { const item = items[i]; if (item.kind === 'file') { const f = item.getAsFile(); if (f) { e.preventDefault(); files.push(f); } } }
		if (files.length > 0) { await receiveFiles(files, 'append'); return; }
		const text = e.clipboardData?.getData('text');
		if (text && text.trim()) handleInput();
	}
	function cancelEdit() { editingMessage = null; messageInput = ''; resetComposerEntityState(); if (textareaElement) textareaElement.style.height = 'auto'; }
	function cancelReply() { replyingTo = null; }
	function clearAfterSend(focus = true) { messageInput = ''; resetComposerEntityState(); suggestions?.close(); showMediaMenu = false; sendCooldownMessage = ''; sendTyping(false, effectiveChannel); if (typingTimeout) clearTimeout(typingTimeout); if (textareaElement) textareaElement.style.height = 'auto'; if (focus) textareaElement?.focus(); }
	/** Before something opens that may close this field: until it is drawn empty, a closing field still reads the old words and would keep them as its draft. */
	async function emptyField(): Promise<void> { clearAfterSend(); await tick(); }
	function admitSend(): boolean {
		if (sendCooldownUntil > Date.now()) {
			sendCooldownMessage = SEND_COOLDOWN_WORDS;
			return false;
		}
		const now = Date.now();
		const burst = checkSendBurst(manualSendTimestamps, now, SEND_BURST_LIMIT, SEND_BURST_WINDOW_MS);
		manualSendTimestamps = burst.updatedTimestamps;
		if (!burst.allowed) {
			sendCooldownUntil = now + SEND_BURST_COOLDOWN_MS;
			sendCooldownMessage = SEND_COOLDOWN_WORDS;
			if (sendCooldownTimer) clearTimeout(sendCooldownTimer);
			sendCooldownTimer = setTimeout(() => {
				sendCooldownUntil = 0;
				sendCooldownMessage = '';
				sendCooldownTimer = null;
			}, SEND_BURST_COOLDOWN_MS);
			return false;
		}
		return true;
	}
	let question: ToastHandle | null = null;
	$effect(() => { void messageInput; return () => { question?.dismiss(); question = null; }; });
	/** A line for Wabi instead of the room. It leaves the field only once Wabi can do what it says. */
	async function runRoomLine(line: RoomLine): Promise<void> {
		suggestions?.close();
		const inputAtSubmit = messageInput;
		if (line.kind === 'ask') {
			const words = $_(`room_cmd.${line.about}`, { values: { typed: line.typed, name: line.name } });
			if (line.about === 'needs_words') { question = toast(words, { tone: 'warning' }); return; }
			question = toast(words, { tone: 'warning', timeout: 8000, action: $_('room_cmd.send_as_message'), onAction: () => { if (messageInput === inputAtSubmit) void handleSubmit(true); } });
			return;
		}
		if (line.name === 'help') {
			// The list that opens on "/" is the help.
			messageInput = '/'; resetComposerEntityState();
			await tick();
			textareaElement?.focus(); textareaElement?.setSelectionRange(1, 1);
			suggestions?.update();
			return;
		}
		commandBusy = true;
		try {
			const act = await prepareRoomCommand(line, { channelId: draftChannel, openPaymentSheet: onOpenPaymentSheet });
			if (!operationCurrent()) return;
			// The field first, so that what opens keeps the focus it takes.
			if (messageInput === inputAtSubmit) await emptyField();
			void act();
		} catch (error) {
			if (!operationCurrent()) return;
			if (!(error instanceof CommandRefusal)) console.error('[Command] Room command failed:', error);
			toast(error instanceof CommandRefusal ? error.message : $_('chat_composer.command_not_sent'), { tone: 'warning' });
		} finally {
			commandBusy = false;
		}
	}
	/** What was opened for an edit while it was on its way has not arrived. It goes, and what stands here is the message now. False when that did not work, or when it may have arrived after all: then it is only a draft. */
	async function insteadOf(row: Message): Promise<boolean> {
		let taken = false;
		commandBusy = true;
		try {
			await editUnsent(effectiveChannel, row, (_channelId, words, { replyTo, entities = [], isSpoiler }) => {
				if (!operationCurrent()) return false;
				editingMessage = null;
				composerEntities = [...reconcileMessageEntities(words, messageInput, entities), ...composerEntities];
				replyingTo = replyTo ? messageOf(replyTo) : null;
				if (isSpoiler) markAsSpoiler = true;
				return (taken = true);
			});
		} finally { commandBusy = false; }
		if (!taken || row.deliveryOutcome !== 'unknown') return taken;
		showToast($_('delivery.check_history'), 'warning');
		return false;
	}
	/** `corrected`: the words of an edit that became a message. They are taken as they stand, and the files beside them stay in their card. */
	async function handleSubmit(asMessage = false, corrected = false) {
		if (isUploading && operationCurrent() && (waitingFiles.length || (messageInput.trim() && messageInput !== goingWords))) showToast($_('chat_composer.rest_waits'), 'info');
		if (isSending || commandBusy || isUploading || !operationCurrent()) return;
		const hasFiles = selectedFiles.length > 0;
		const hasText = Boolean(messageInput.trim());
		if (!hasFiles && !hasText) return;
		// The person's own shortcut first, so that it can stand for a command. The field keeps what was typed.
		const typed = editingMessage || corrected ? messageInput : expandInputWithChatAlias(messageInput);
		// Before files, edits and the room's own commands: a settings command, mistyped or not, stays on this device.
		const pollCommand = !editingMessage ? readPollCommand(typed) : null;
		if (pollCommand) {
			suggestions?.close();
			await addPoll(pollCommand.question, messageInput);
			return;
		}
		const forABot = isForABot(typed, botCommands);
		const settingsCommand = forABot ? null : readSettingsCommand(typed);
		if (settingsCommand) {
			suggestions?.close();
			if (explainSettingsCommand(settingsCommand)) return;
			// The field first, so that Settings keeps the focus it takes. An edit it was typed into is dropped unsaved.
			editingMessage = null;
			await emptyField();
			try { await runSettingsCommand(settingsCommand); }
			catch (error) { console.error('[Command] Settings command failed:', error); showToast($_('settings_cmd.failed'), 'error'); }
			return;
		}
		const roomLine = asMessage || editingMessage || forABot ? null : readRoomLine(typed, userHasModeratorTools($currentUser));
		if (roomLine) { await runRoomLine(roomLine); return; }
		if (sendCooldownUntil > Date.now()) {
			sendCooldownMessage = SEND_COOLDOWN_WORDS;
			return;
		}
		// An edit first. The files beside it stay in their card for the next message.
		if (hasFiles && !((editingMessage || corrected) && hasText)) {
			void uploadSelectedFiles();
			return;
		}
		const unsent = editingMessage ? unsentSince(effectiveChannel, editingMessage.id) : undefined;
		if (unsent) {
			if (await insteadOf(unsent)) await handleSubmit(true, true);
			return;
		}
		// Nothing is left to change. The words stay in the field, and the next press sends them.
		if (unsent === null) { editingMessage = null; showToast($_('delivery.why_message_gone'), 'warning'); return; }
		if (editingMessage) {
			const { id } = editingMessage;
			const edited = filterOutgoing(processOutgoingText(messageInput.trim(), { writeUpperCaseEnabled: false, unicodeEmojisEnabled, emojis: $emojis as unknown as Emoji[] }));
			if (edited === null) return;
			const submitted = snapshotDraft();
			draftOwner.save(submitted);
			const transaction = draftOwner.beginSend();
			if (!transaction) return;
			commandBusy = true;
			try {
				// An edit that did not leave stays open with its words, and the reason has been said.
				if (await editMessage(effectiveChannel, id, edited)) transaction.settle(draft => settleComposerEdit(draft, submitted));
				if (operationCurrent() && !messageInput) clearAfterSend();
			} finally { commandBusy = false; transaction.finish(); }
			return;
		}

		const out = outgoingWords(typed);
		if (!out) return;
		if (!out.words) {
			showToast($_('chat_composer.empty_after_processing'), 'warning');
			return;
		}

		if (!admitSend()) return;

		if (!effectiveChannel) {
			showToast($_('chat_composer.no_channel_selected'), 'error');
			return;
		}

		const text = out.text;
		const replyId = replyingTo?.id;
		const spoiler = markAsSpoiler || out.spoiler;

		const payloads: Array<{ text: string; type: string; opts: Record<string, unknown> }> = [];
		if (splitLargeMessagesEnabled && out.words.length > splitLargeMessagesChunkSize) {
			// Split first and dressed part by part, or a cover would lose its end at the seam.
			const chunks = splitMessageForSending(out.words, splitLargeMessagesChunkSize, wholePlaces).map(out.dress);
			if (chunks.length === 0) {
				showToast($_('chat_composer.unable_split'), 'error');
				return;
			}
			const whole = chunks.join('\n');
			const chunkEntities = splitEntitiesForChunks(whole, chunks, resolveOutgoingPlaceEntities(whole));
			for (const [i, chunk] of chunks.entries()) {
				payloads.push({
					text: chunk,
					type: 'text',
					opts: {
						replyTo: i === 0 ? replyId : undefined,
						isSpoiler: spoiler,
						entities: chunkEntities[i]
					}
				});
			}
		} else {
			// The shared send boundary encrypts exactly once, after message-kind
			// detection. Encrypting here as well nested an E2EE envelope inside a
			// second one and made the recipient see ciphertext after decryption.
			const kind = detectMessageKind(text, $emojis as unknown as Emoji[]);
			if (kind.type === 'emoji') {
				payloads.push({
					text,
					type: 'emoji',
					opts: {
						emojiUrl: kind.emojiUrl,
						emojiName: kind.emojiName,
						replyTo: replyId,
						isSpoiler: spoiler
					}
				});
			} else {
				payloads.push({
					text,
					type: 'text',
					opts: {
						replyTo: replyId,
						isSpoiler: spoiler,
						entities: resolveOutgoingPlaceEntities(text)
					}
				});
			}
		}

		// A handed-off chunk is no longer a draft. Track the pending handoff
		// through remounts, but only this mounted owner may submit the next part.
		draftOwner.save(snapshotDraft());
		const transaction = draftOwner.beginSend();
		if (!transaction) return;
		let pendingText = messageInput;
		try {
			const result = await sendComposerBatch({
				payloads,
				canContinue: operationCurrent,
				send: payload => sendChatMessage(draftChannel, payload.text, payload.type, payload.opts),
				accepted: sent => {
					const remaining = payloads.slice(sent);
					const text = remaining.map(payload => payload.text).join('\n\n');
					let offset = 0;
					const entities = remaining.flatMap(payload => {
						const next = ((payload.opts.entities as MessageEntity[] | undefined) || []).map(entity => ({ ...entity, start: entity.start + offset, end: entity.end + offset }));
						offset += payload.text.length + 2;
						return next;
					});
					const expectedText = pendingText;
					const clearSpoiler = remaining.length === 0 && !channelForceSpoiler && !selectedFiles.length;
					transaction.settle(draft => settleComposerText(draft, { expectedText, text, entities, replyId, spoiler, clearSpoiler }));
					pendingText = text;
				}
			});
			if (!operationCurrent()) return;
			if (result.reason) {
				// Part of a long message is on its way: that is worth saying beside the reason.
				if (!result.told || result.sent > 0) showToast(result.sent > 0 ? $_('chat_composer.sent_partial', { values: { sent: result.sent, total: payloads.length } }) : $_('chat_composer.message_not_sent'), 'error');
			} else if (!messageInput) {
				suggestions?.close(); showMediaMenu = false; sendCooldownMessage = '';
				sendTyping(false, draftChannel);
				if (typingTimeout) clearTimeout(typingTimeout);
				textareaElement?.focus();
			}
		} finally { transaction.finish(); recheckRoomPrivacy(); }
	}
	/** A line that asks Wabi for something. It is never the caption of a GIF, a photo or a recording. */
	const forWabi = (typed: string) => isForWabi(typed, userHasModeratorTools($currentUser), botCommands);
	async function handleGifSelect(event: CustomEvent<string>) {
		if (isSending || isUploading || !operationCurrent()) return;
		const submittedInput = messageInput;
		const submittedCaption = gifCaptionInput;
		const dedicatedCaption = gifCaptionerDedicatedCaptionFieldEnabled;
		// The words that go along. A line for Wabi, an edit, the words of files that wait and more than a caption holds stay in the field.
		const typed = dedicatedCaption ? gifCaptionInput : expandInputWithChatAlias(messageInput);
		const captioned = gifCaptionerEnabled && typed.trim().length <= MAX_GIF_CAPTION_LENGTH
			&& (dedicatedCaption || (!editingMessage && !selectedFiles.length && !forWabi(typed)));
		const pollCommand = gifCaptionerEnabled && !dedicatedCaption && !editingMessage ? readPollCommand(typed) : null;
		const out = outgoingWords(captioned ? typed : '');
		if (!out) return;
		const caption = out.text;
		if (!effectiveChannel) {
			showToast($_('chat_composer.no_channel_selected'), 'error');
			return;
		}
		const submittedReplyId = replyingTo?.id;
		const submittedSpoiler = markAsSpoiler;
		draftOwner.save(snapshotDraft());
		const transaction = draftOwner.beginSend();
		if (!transaction) return;
		try {
		const result = await sendComposerBatch({
			payloads: [event.detail], canContinue: operationCurrent,
			send: gifUrl => sendChatMessage(draftChannel, caption, 'gif', {
				gifUrl,
				replyTo: submittedReplyId,
				isSpoiler: submittedSpoiler || out.spoiler,
				entities: resolveOutgoingPlaceEntities(caption)
			}),
			accepted: () => transaction.settle(draft => settleComposerExtra(draft, {
				...(captioned && (dedicatedCaption ? { gifCaption: submittedCaption } : { text: submittedInput })),
				replyId: submittedReplyId, spoiler: submittedSpoiler, clearSpoiler: !channelForceSpoiler
			}))
		});
		if (!operationCurrent()) return;
		if (result.reason) { if (!result.told) showToast($_('chat_composer.gif_not_sent'), 'error'); return; }
		suggestions?.close();
		showEmojiPicker = false;
		showMediaMenu = false;
		sendTyping(false, effectiveChannel);
		if (typingTimeout) clearTimeout(typingTimeout);
		if (textareaElement) textareaElement.style.height = 'auto';
		textareaElement?.focus();
		// `/poll` beside it is not its caption: that line gets its form, as it does with Enter.
		if (pollCommand && messageInput === submittedInput) void addPoll(pollCommand.question, messageInput);
		} finally { transaction.finish(); recheckRoomPrivacy(); }
	}
	// Stickers take the normal guarded send path, independent of text, files,
	// and entities the user may still be drafting in this composer.
	async function sendSticker(sticker: Emoji) {
		if (editingMessage || isSending || commandBusy || isUploading || postingBlocked ||
			!operationCurrent() || !draftChannel || !admitSend()) return;
		const replyId = replyingTo?.id;
		const spoiler = markAsSpoiler;
		draftOwner.save(snapshotDraft());
		const transaction = draftOwner.beginSend();
		if (!transaction) return;
		try {
			const result = await sendComposerBatch({
				payloads: [sticker], canContinue: operationCurrent,
				send: item => sendChatMessage(draftChannel, ':' + item.name + ':', 'emoji', {
					emojiUrl: item.url, emojiName: item.name, replyTo: replyId, isSpoiler: spoiler
				}),
				accepted: () => transaction.settle(draft => settleComposerExtra(draft, { replyId, spoiler, clearSpoiler: !channelForceSpoiler }))
			});
			if (!operationCurrent()) return;
			if (result.reason) { if (!result.told) showToast($_('chat_composer.message_not_sent'), 'error'); }
			else {
				showEmojiPicker = false;
				textareaElement?.focus({ preventScroll: true });
			}
		} finally { transaction.finish(); recheckRoomPrivacy(); }
	}
	function handleEmojiSelect(event: CustomEvent<{ emoji: Emoji }>) {
		const { emoji } = event.detail;
		showMediaMenu = false;
		if (emoji.type === 'sticker') { void sendSticker(emoji); return; }
		showEmojiPicker = false;
		if (!textareaElement || !operationCurrent()) return;
		addQuickReactionCustomEmojiId(emoji.id);
		const { selectionStart, selectionEnd } = textareaElement;
		const token = emoteToken(emoji);
		const addSpace = token.startsWith(':') && /[\w:/]$/.test(messageInput.slice(0, selectionStart));
		insertSuggestion(selectionStart, selectionEnd, (addSpace ? ' ' : '') + token);
		textareaElement.focus({ preventScroll: true });
	}
	function clearFilePreviews(): void { videoCompressionController?.clearCompressionMetadata(filePreviews.map(i => i.file)); for (const item of filePreviews) revokePreviewUrl(item.preview); filePreviews = []; selectedFiles = []; noAlbum(); }
	function applySelectedFiles(files: File[], mode: 'replace' | 'append'): void { if (mode === 'replace') clearFilePreviews(); const waiting = filePreviews.length; const b = enforcePreviewBudget([...filePreviews, ...buildPreviewEntries(files)], [...selectedFiles, ...files], MAX_FILE_PREVIEW_IMAGES, waiting); filePreviews = b.previews; selectedFiles = b.files; if (b.dropped > 0) showToast($_('chat_composer.pictures_left_out', { values: { max: MAX_FILE_PREVIEW_IMAGES, count: b.dropped } }), 'warning'); }
	async function prepareIncomingFiles(files: File[]): Promise<File[]> { for (const file of files) { if (file.size > MAX_UPLOAD_FILE_BYTES) { showToast($_('chat_composer.file_too_large', { values: { name: file.name, size: formatFileMb(file.size) } }), 'error'); return []; } } const prepared: File[] = []; for (const file of files) { const candidate = videoCompressionController ? await videoCompressionController.maybeCompressVideoFile(file) : file; if (candidate) prepared.push(candidate); } return prepared; }
	// Picking files again adds to the batch (as paste and drop do) instead of replacing it.
	// Same file picked twice is ignored so a repeat tap cannot double-send it.
	async function handleFileSelect(event: Event) { const input = event.target as HTMLInputElement; const files = Array.from(input.files || []); input.value = ''; await addPickedFiles(files); if (files.length) textareaElement?.focus(); }
	async function addPickedFiles(files: File[]) { if (files.length === 0) return; const seen = new Set(selectedFiles.map(fileIdentity)); const fresh = files.filter((file) => { const key = fileIdentity(file); if (seen.has(key)) return false; seen.add(key); return true; }); if (fresh.length > 0) await receiveFiles(fresh, 'append'); }
	async function openGallery(): Promise<void> {
		if (!isAndroidApp()) { mediaInput?.click(); return; }
		try {
			const { files, left } = await pickAndroidMedia(MAX_FILE_PREVIEW_IMAGES);
			if (!operationCurrent()) return;
			if (left.length > 0) showToast($_('phone_share.left_out', { values: { names: left.join(', ') } }), 'warning');
			await addPickedFiles(files);
		} catch (error) { console.warn('[composer] the photo picker did not open:', error); mediaInput?.click(); }
	}
	// Shared from another app, and the person chose this room (share/SharedInHost.svelte): a draft like any other.
	$effect(() => { const shared = $sharedIntoRoom; if (shared?.channelId === draftChannel) untrack(() => void takeShared(shared.id)); });
	let sharedOnItsWay: SharedIntoRoom | null = null;
	async function takeShared(id: string): Promise<void> {
		if (postingBlocked || !operationCurrent()) return;
		const shared = takeSharedIntoRoom(id, draftChannel);
		if (!shared) return;
		// Not for this room. It stays on the device, and they are asked again where it should go.
		if (shared.files.length > 0 && refusesFiles()) { shared.back(); return; }
		// All of it or nothing: getting files ready can take a while, and the person may leave meanwhile.
		sharedOnItsWay = shared;
		const files = await prepareIncomingFiles(shared.files);
		if (sharedOnItsWay !== shared) return;
		sharedOnItsWay = null;
		if (!operationCurrent()) { shared.back(); return; }
		if (editingMessage) cancelEdit();
		if (shared.text) { messageInput = messageInput.trim() ? `${messageInput}\n\n${shared.text}` : shared.text; syncComposerEntities(); }
		if (files.length > 0) applySelectedFiles(files, 'append');
		shared.taken();
	}
	function fileIdentity(file: File): string { return `${file.name}\u0000${file.size}\u0000${file.lastModified}`; }
	function removeFile(file: File) { revokePreviewUrl(filePreviews.find((entry) => entry.file === file)?.preview); videoCompressionController?.deleteCompressionMetadata(file); selectedFiles = selectedFiles.filter((other) => other !== file); filePreviews = filePreviews.filter((entry) => entry.file !== file); }
	function handleAlbumUploadToggle(checked: boolean): void { noAlbum(); if (!checked) return; createAlbumFromUpload = true; uploadAlbumName = suggestedAlbumName; void loadUploadAlbums(); }
	let albumsAsked = false;
	async function loadUploadAlbums(): Promise<void> {
		albumsAsked = true;
		const scope = getMediaAlbumScope($channels.find(ch => ch.id === effectiveChannel));
		const token = getAuthToken();
		if (!scope || !token) return;
		try {
			const { listMediaAlbums } = await import('$lib/api');
			uploadAlbums = await listMediaAlbums(token, scope.scopeType, scope.scopeId, 100);
			// Deleted meanwhile.
			if (!uploadAlbums.some((album) => album.id === uploadAlbum?.id)) uploadAlbum = null;
		} catch {
			uploadAlbums = uploadAlbum ? [uploadAlbum] : [];
			albumsAsked = false;
		}
	}
	/** An album that was asked for under this name is there now, whatever becomes of the message. What still waits, or has to be sent again, goes into it too. */
	function goOnInAlbum(made: ComposerDraft['album'], name: string): boolean {
		if (!operationCurrent() || !createAlbumFromUpload || uploadAlbum || uploadAlbumName !== name) return false;
		uploadAlbums = [made, ...uploadAlbums];
		uploadAlbum = made;
		return true;
	}
	async function uploadSelectedFiles() { await uploadDraft({ ...snapshotDraft(), createAlbum: createAlbumFromUpload && albumEligibleSelection }); }
	async function uploadDraft(submitted: ComposerDraft): Promise<void> {
		if (submitted.files.length === 0 || isUploading || isSending || !operationCurrent() || refusesFiles()) return;
		const activeChannel = $channels.find(ch => ch.id === effectiveChannel);
		const dmOtherUser = activeChannel?.type === 'dm' ? getDMOtherUser(activeChannel, $currentUser, $userLookup) : null;
		const dmOtherDbUserId = typeof dmOtherUser?.dbUserId === 'number' ? dmOtherUser.dbUserId : null;
		const authToken = getAuthToken();
		const albumScope = submitted.createAlbum ? getMediaAlbumScope(activeChannel) : null;
		if (submitted.createAlbum && !authToken) { showToast($_('chat_composer.album_sign_in'), 'warning'); return; }
		if (submitted.createAlbum && !albumScope) { showToast($_('chat_composer.album_scope'), 'error'); return; }
		// Before anything goes up. "submitted" keeps the words as typed: the field is emptied by comparing with them.
		const caption = outgoingWords(expandInputWithChatAlias(submitted.text));
		if (!caption) return;
		const suggested = nameForAlbum(submitted.text, submitted.spoiler);
		const albumName = submitted.albumName.trim() || suggested;
		isUploading = true;
		uploadNotice?.dismiss();
		goingUp = submitted.files;
		goingWords = submitted.text;
		uploadStatusLabel = get(_)('chat.upload.uploading');
		uploadProgress = 0;
		arrival.start(submitted.files);
		const stop = new AbortController();
		uploadStop = stop; uploadStopState = 'ready';
		const uploadCurrent = () => operationCurrent() && !stop.signal.aborted;
		const account = composerDraftRealm();
		try {
			const captionEntities = resolveOutgoingPlaceEntities(caption.text);
			for (let again = false; ; again = true) {
				const spec = await orchestrateUpload({ files: submitted.files, channelId: draftChannel, channelType: roomType, dmChannelId: activeChannel?.type === 'dm' ? activeChannel.id : undefined, dmOtherDbUserId, authToken, messageInput: caption.text, replyToId: submitted.reply?.id, markAsSpoiler: submitted.spoiler || caption.spoiler, captionEntities, createAlbum: submitted.createAlbum, albumName, albumNameSuggested: albumName === suggested, albumScopeType: albumScope?.scopeType ?? null, albumScopeId: albumScope?.scopeId ?? null, targetAlbum: submitted.createAlbum ? submitted.album : null, onAlbumMade: album => goOnInAlbum(album, submitted.albumName), onEarlierCopyStays: (file, album) => showToast($_('chat_composer.earlier_copy_stays', { values: { file, album } }), 'warning', 12000), getCompressionMetadata: f => videoCompressionController?.getCompressionMetadata(f), onProgress: (pct, exact) => { uploadProgress = pct; arrival.progress(exact); }, isCurrent: uploadCurrent, signal: stop.signal });
				if (!operationCurrent()) return;
				if (stop.signal.aborted) throw new Error('Upload stopped');
				// The files are on the server and the message is being handed off: nothing is left to stop.
				uploadStopState = 'none';
				// Only an issued message handoff survives retirement. Upload requests
				// still stop when their editor leaves; an accepted handoff must consume
				// its files in the replacement draft instead of inviting a duplicate.
				draftOwner.save(snapshotDraft());
				const transaction = draftOwner.beginSend();
				if (!transaction) return;
				try {
					const result = await sendComposerBatch({ payloads: [spec], canContinue: operationCurrent,
						send: payload => sendChatMessage(draftChannel, payload.text, payload.type, payload.options, { filesStillHere: true }),
						accepted: () => transaction.settle(draft => settleComposerUpload(draft, { ...submitted, text: goingWords ?? '' }, !channelForceSpoiler)) });
					// Also when they look at another room by now: nobody else does it then.
					if (result.reason) await notPosted(submitted.files, draftChannel);
					if (!operationCurrent()) return;
					if (!again && (result.reason === 'files_stay' || result.reason === 'files_old_key')) {
						// The chat was encrypted, or got another key, after they went up. Nothing was posted: they go up once more, for the chat as it is now.
						uploadStopState = 'ready'; uploadProgress = 0; arrival.start(submitted.files);
						continue;
					}
					if (result.reason) {
						if (!result.told) showToast($_(result.reason === 'files_stay' ? 'chat_composer.encrypted_meanwhile' : 'chat_composer.uploaded_not_sent'), 'error');
						return;
					}
					// Files chosen meanwhile are waiting in their card: then there is no room to linger.
					if (filePreviews.length === 0) arrival.accept(sendingBox?.offsetHeight ?? 0);
					textareaElement?.focus();
					return;
				} finally { transaction.finish(); recheckRoomPrivacy(); }
			}
		} catch (error) {
			if (!operationCurrent()) {
				// The editor left: its upload ends without a word. Only what an album still shows of a chat that is encrypted by now is said.
				if (error instanceof NoAlbumHereError && error.stillIn && composerDraftRealm() === account) toast(uploadFailureText(error), { tone: 'error', timeout: 12000 });
			}
			// Also after Stop: an album of a chat that is encrypted by now may still have some of them.
			else if (!(error instanceof NoAlbumHereError) && (stop.signal.aborted || error instanceof NotSent)) { showToast($_('chat_composer.upload_stopped'), 'info'); if (!$isMobile) textareaElement?.focus(); }
			else {
				console.error('Upload error:', error); uploadNotice = toast(uploadFailureText(error), { tone: 'error', timeout: error instanceof NoAlbumHereError && error.stillIn ? 12000 : 6000 });
				if (albumIsGone(error)) void loadUploadAlbums();
				// An encrypted chat has no albums: the next press sends them without.
				if (error instanceof NoAlbumHereError) { noAlbum(); recheckRoomPrivacy(); }
			}
		} finally { isUploading = false; goingUp = []; goingWords = null; uploadStop = null; uploadStopState = 'none'; uploadStatusLabel = ''; uploadProgress = 0; arrival.over(); }
	}
	function stopUpload(): void { if (!uploadStop || uploadStopState !== 'ready') return; uploadStopState = 'stopping'; uploadStatusLabel = get(_)('chat.upload.stopping'); arrival.stopping(); uploadStop.abort(); }
	async function handlePhotoCapture(event: CustomEvent<Blob>) { const blob = event.detail; const file = new File([blob], `photo-${Date.now()}.jpg`, { type: 'image/jpeg' }); if (file.size > 10 * 1024 * 1024) { showToast($_('chat_composer.photo_too_large'), 'error'); return; } await sendCapture(file); }
	async function handleAudioSend(event: CustomEvent<Blob>) { const blob = event.detail; const ext = recordingEnding(blob.type); const file = new File([blob], `audio-${Date.now()}.${ext}`, { type: blob.type }); if (file.size > 10 * 1024 * 1024) { showToast($_('chat_composer.audio_too_large'), 'error'); return; } await sendCapture(file); }
	/** It joins the card before it goes up, so one that does not get through waits there and is not lost. */
	async function sendCapture(file: File): Promise<void> {
		const submitted = captureDraft(snapshotDraft(), file, forWabi(expandInputWithChatAlias(messageInput)));
		selectedFiles = [...selectedFiles, file];
		filePreviews = [...filePreviews, ...buildPreviewEntries([file])];
		if (isUploading || isSending) { showToast($_('chat_composer.capture_waits'), 'info'); return; }
		await uploadDraft(submitted);
	}
	function ensureEmojiPickerLoaded(): void { if (EmojiPickerComponent || emojiPickerLoadPromise) return; emojiPickerLoadFailed = false; emojiPickerLoadPromise = import('../EmojiPicker.svelte').then(mod => { EmojiPickerComponent = mod.default; }).catch(err => { console.error('Failed to load EmojiPicker:', err); emojiPickerLoadFailed = true; }).finally(() => { emojiPickerLoadPromise = null; }); }
	// The attach menu (ui/Menu) closes itself on an outside click, Esc or Tab.
	function handleGlobalClick(event: MouseEvent) {
		// The clicked button can unmount (e.g. Done or Clear) before the click
		// reaches document. Its original event path still includes this picker.
		const path = event.composedPath();
		if ((emojiPickerContainer && path.includes(emojiPickerContainer)) ||
			(emojiPickerButton && path.includes(emojiPickerButton))) return;
		showEmojiPicker = false;
	}
	function closeEmojiPicker() {
		showEmojiPicker = false;
		emojiPickerButton?.focus({ preventScroll: true });
	}
	onMount(() => {
		// An already-issued handoff may settle between construction and mount.
		const latestDraft = draftOwner.read();
		if (latestDraft && latestDraft !== restoredDraft) {
			applySettledDraft(latestDraft);
		}
		replyingTo = latestDraft?.reply || null;
		draftOwner.hold(() => untrack(snapshotDraft));
		isSending = draftOwner.isSending();
		const unsubscribeSend = draftOwner.onSendState((pending, update) => {
			if (!operationCurrent()) return;
			isSending = pending;
			if (update) {
				const snapshot = snapshotDraft();
				const next = update(snapshot);
				if (next !== snapshot) {
					applySettledDraft(next);
					draftOwner.save(next); autoResizeTextarea();
				}
			}
		});
		autoResizeTextarea(); document.addEventListener('click', handleGlobalClick); void loadPlaceRegistry();
		// A field whose width changes (a side panel opening, the window resizing, a hidden view being shown) wraps its words
		// differently, so its height has to follow; before, it only recomputed when you typed.
		let fieldWidth = textareaElement?.clientWidth ?? 0;
		const fieldObserver = typeof ResizeObserver !== 'undefined' && textareaElement
			? new ResizeObserver(() => { const width = textareaElement?.clientWidth ?? 0; if (width !== fieldWidth) { fieldWidth = width; autoResizeTextarea(); } })
			: null;
		if (fieldObserver && textareaElement) fieldObserver.observe(textareaElement);
		const stopTrackingStream = trackStream();
		return () => { unsubscribeSend(); document.removeEventListener('click', handleGlobalClick); stopTrackingStream(); fieldObserver?.disconnect(); };
	});
	// Text that changes without typing (a restored draft, editing your last message, a mention or emoji inserted, a send
	// that clears it) must also reshape the field; only the input event did before.
	$effect(() => { void messageInput; void tick().then(() => autoResizeTextarea()); });
	// The stream this field writes under (composerGeometry): end where its rules end (its
	// scrollbar included) and keep its newest message in view while it gets shorter: the field
	// grows, or comes back from under a call together with the call's bar.
	function trackStream(): () => void {
		const scroller = streamScrollerFor(composerRoot);
		if (!scroller || typeof ResizeObserver === 'undefined') return () => {};
		let { clientHeight: height, offsetWidth: width } = scroller;
		const measure = () => { streamScrollbar = streamScrollbarInset(scroller); };
		const observer = new ResizeObserver(() => {
			// With another width the words wrap anew, and how much shorter it got says nothing.
			if (scroller.offsetWidth === width) followStreamBottom(scroller, height - scroller.clientHeight);
			({ clientHeight: height, offsetWidth: width } = scroller);
			measure();
		});
		observer.observe(scroller);
		measure();
		return () => observer.disconnect();
	}
	onDestroy(() => {
		sharedOnItsWay?.back(); sharedOnItsWay = null;
		draftOwner.save(snapshotDraft());
		draftOwner.release();
		mounted = false;
		arrival.drop();
		if (typingTimeout) clearTimeout(typingTimeout);
		clearFilePreviews();
		if (sendCooldownTimer) { clearTimeout(sendCooldownTimer); sendCooldownTimer = null; }
	});
</script>

<VideoCompressionController bind:this={videoCompressionController} />

<CameraCapture isOpen={showCameraCapture} on:close={() => (showCameraCapture = false)} on:capture={handlePhotoCapture} />
<AudioRecorder isOpen={showAudioRecorder} on:close={() => (showAudioRecorder = false)} on:send={handleAudioSend} />

<!-- The footer band (§7.20, D20, D21): the field's top edge sits on the footer rule and spans the
     stream's avatar column to its page edge; the colophon says who can read this room. Anything
     the draft needs above the field (reply, files, progress) stacks upward from it. -->
<div class="composer" class:composer--hidden={underCall} bind:this={composerRoot} use:cornerBar={MESSAGE_BOX_ZONE} style:--composer-scrollbar={streamScrollbar > 0 ? `${streamScrollbar}px` : null}>
	<div class="composer__page">
		{#if postingBlocked}
		<p class="composer__notice"><Icon name="info" size={14} /><span>{$_('chat.compose.announcement_staff_only')}</span></p>
		{:else}
		{#if showEmojiPicker}
			<div class="emoji-picker-container" bind:this={emojiPickerContainer} popover="manual" {@attach placeComposerPicker}>
				{#if EmojiPickerComponent}
					<EmojiPickerComponent reactionsOnly={!!editingMessage} on:select={handleEmojiSelect} on:gif={handleGifSelect} on:close={closeEmojiPicker} />
				{:else if emojiPickerLoadFailed}
					<div class="emoji-picker-loading error" role="alert">
						<span>{$_('chat_composer.emoji_panel_failed')}</span>
						<button type="button" class="w-btn w-btn--sm" onclick={stopPropagation(ensureEmojiPickerLoaded)}>{$_('chat_composer.retry')}</button>
					</div>
				{:else}
					<div class="emoji-picker-loading">{$_('emoji_picker.loading')}</div>
				{/if}
			</div>
		{/if}
		<TextSuggestions bind:this={suggestions} field={textareaElement} {botCommands} providers={editingMessage ? proseProviders : isPrivateConversationType(roomType) ? privateChatProviders : chatProviders}
			includeGames={!editingMessage} replace={insertSuggestion} />
		<EditReplyStatus {editingMessage} {replyingTo} roomCovered={channelForceSpoiler} covered={markAsSpoiler && !channelForceSpoiler && !waitingPreviews.length && !isUploading} onCancelEdit={cancelEdit} onCancelReply={cancelReply} onUncover={() => { markAsSpoiler = false; if (!$isMobile) textareaElement?.focus(); }} />
		{#if waitingPreviews.length > 0}<FileUploadPreview filePreviews={waitingPreviews} bind:markAsSpoiler spoilerLocked={channelForceSpoiler} {albumEligibleSelection} {createAlbumFromUpload} bind:uploadAlbumName albums={uploadAlbums} bind:album={uploadAlbum} {suggestedAlbumName} onAlbumUploadToggle={handleAlbumUploadToggle} onAlbumsWanted={() => { if (!albumsAsked) void loadUploadAlbums(); }} onCancelUpload={() => { waitingFiles.forEach(removeFile); noAlbum(); }} onRemoveFile={removeFile} />{/if}
		{#if photoPreviewNotice}<p class="composer__notice" data-photo-preview-notice><Icon name="info" size={14} /><span>{$_('chat.compose.photo_preview_notice')}</span></p>{/if}
		<div class="composer__sending" class:composer__sending--landing={$arrival.stage === 'landing'} style:height={$arrival.stage === 'landing' ? `${$arrival.height}px` : null} bind:this={sendingBox}>
			{#if $arrival.views && $arrival.stage !== 'idle'}
				{@const Pictures = $arrival.views.Row}
				{#key $arrival.id}<Pictures state={$arrival} box={sendingBox} ondone={arrival.drop} />{/key}
			{/if}
			{#if isUploading}
				<!-- The words are announced once when the upload starts; the percentage is a progressbar
				     value assistive tech can read on demand, never a live region that speaks every tick. -->
				<div class="composer__progress">
					<span class="composer__progress-words"><span role="status">{uploadStatusLabel || $_('chat.upload.uploading')}</span><span class="composer__progress-count" aria-hidden="true">{uploadProgress}%</span>{#if uploadStopState !== 'none'}<button type="button" class="w-btn w-btn--sm composer__progress-stop" aria-label={$_('chat.upload.stop_label')} disabled={uploadStopState === 'stopping'} onclick={stopUpload}>{$_('chat.upload.stop')}</button>{/if}</span>
					<span
						class="composer__progress-track"
						role="progressbar"
						aria-label={uploadStatusLabel || $_('chat.upload.uploading')}
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={uploadProgress}
					><span class="composer__progress-fill" style:width={`${uploadProgress}%`}></span></span>
				</div>
			{/if}
		</div>
		<input type="file" bind:this={fileInput} onchange={handleFileSelect} multiple hidden />
		{#if roomChannel?.type === 'dm'}<input type="file" bind:this={directInput} multiple hidden />{/if}
		<input type="file" bind:this={mediaInput} accept="image/*,video/*" onchange={handleFileSelect} multiple hidden data-media-input />
		{#if commandSlow}<div class="composer__notice" role="status"><Icon name="clock" size={14} /><span>{$_('common.loading')}</span></div>{/if}
		{#if sendCooldownMessage}<div class="composer__notice" role="status" aria-live="polite"><Icon name="clock" size={14} /><span>{sendCooldownMessage}</span></div>{/if}
		{#if unicodeEmojisEnabled && unicodeComposerPreviewTokens > 0 && unicodeComposerPreview !== messageInput}<div class="composer__aside unicode-conversion-hint">{$_('chat_composer.unicode_preview', { values: { text: unicodeComposerPreview } })}</div>{/if}
		{#if gifCaptionerEnabled && gifCaptionerDedicatedCaptionFieldEnabled}<div class="gif-caption-draft-row"><input type="text" class="w-field gif-caption-draft-input" bind:value={gifCaptionInput} maxlength={MAX_GIF_CAPTION_LENGTH} placeholder={$_('chat_composer.gif_caption_placeholder')} aria-label={$_('chat_composer.gif_caption_label')} /><span class="gif-caption-draft-count" class:warn={gifCaptionDraftWarn}>{gifCaptionDraftLength} / {MAX_GIF_CAPTION_LENGTH}</span></div>{#if unicodeEmojisEnabled && unicodeGifCaptionPreviewTokens > 0 && unicodeGifCaptionPreview !== gifCaptionInput}<div class="composer__aside unicode-conversion-hint">{$_('chat_composer.gif_caption_preview', { values: { text: unicodeGifCaptionPreview } })}</div>{/if}{/if}
		<div class="composer__field" data-toast-anchor>
			<textarea class="composer__input" bind:this={textareaElement} bind:value={messageInput} onpaste={handlePaste} oninput={event => { handleInput(); if (!(event instanceof InputEvent && event.isComposing)) handleInputChange(); }} oncompositionend={handleInputChange} onkeydown={handleKeyDown} onfocus={() => { isTextareaFocused = true; recheckRoomPrivacy(); }} onblur={() => { isTextareaFocused = false; }} placeholder={fieldLabel} aria-label={fieldLabel} aria-describedby={showColophon && newlineHintShown ? hintId : undefined} maxlength={composerInputMaxLength} spellcheck={composerSpellcheckEnabled} enterkeyhint="send" rows="1"></textarea>
			{#if composerCharCounterEnabled && composerCharCounterVisible}<span class="composer__counter" class:composer__counter--warn={composerCharCounterWarn}>{composerCharCount} / {composerInputMaxLength}</span>{/if}
			<div class="composer__tools">
				{#if attachRows.length > 0}
				<Tooltip text={$_('chat.compose.attach')}>
					<Menu
						items={attachRows}
						label={$_('chat.compose.add_media')}
						triggerLabel={$_('chat.compose.attach')}
						class="w-ibtn composer__tool"
						align="end"
						heading={$isMobile ? $_('chat.compose.add_media') : null}
						bind:open={showMediaMenu}
						onpointerenter={askAboutPayments}
						onopenchange={(open) => { if (open) { showEmojiPicker = false; askAboutPayments(); } }}
					>
						<Icon name="clip" />
					</Menu>
				</Tooltip>
				{/if}
				{#if !$isMobile}
					<Tooltip text={$_('chat.compose.add_emoji')}>
						<button
							bind:this={emojiPickerButton}
							type="button"
							class="w-ibtn composer__tool"
							aria-label={$_('chat.compose.add_emoji')}
							aria-haspopup="dialog"
							aria-expanded={showEmojiPicker}
							onclick={stopPropagation(() => { if (showEmojiPicker) showEmojiPicker = false; else openEmojiPicker(); })}
						><Icon name="smile" /></button>
					</Tooltip>
				{/if}
				<Tooltip text={sendLabel} shortcut={sendReady ? 'Enter' : undefined}>
					<button
						type="button"
						class="w-ibtn composer__send"
						class:composer__send--ready={sendReady}
						aria-label={sendLabel}
						aria-disabled={!sendReady}
						onclick={() => { if (sendReady || isUploading) void handleSubmit(); }}
					><Icon name="send" /></button>
				</Tooltip>
			</div>
		</div>
		{/if}
		{#if showColophon}
			<div class="composer__colophon">
				<PrivacyBadge variant="colophon" input={privacyInput} room={roomFact} retention={keptSource} aside={aiSpaceWords} />
				<span class="composer__hint" class:composer__hint--shown={newlineHintShown} id={hintId}>{$_('chat.compose.newline_hint')}</span>
			</div>
		{/if}
	</div>
</div>
