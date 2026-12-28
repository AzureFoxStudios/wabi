<script lang="ts">
	import { listedMembers } from '$lib/guestMemberVisibility';
	import { stopPropagation } from 'svelte/legacy';

	import { createEventDispatcher, onDestroy, onMount, tick, untrack } from 'svelte';
	import { composerDrafts, type ComposerDraft } from '$lib/composerDraftState';
	import { sendComposerBatch } from '$lib/composerSendBatch';
	import { settleComposerText, settleComposerUpload } from '$lib/composerSendSettlement';
	import { captureGroupAccess } from '$lib/groupAccess';
	import { get } from 'svelte/store';
	import { channelMessages, channels, currentChannel, currentUser, editMessage, emojis, getDMOtherUser, sendMessage, sendTyping, userLookup, users, type Emoji, type Message, type MessageEntity, type User } from '$lib/socket';
	import { isOwnMessage } from '$lib/userLookupStore';
	import { pinChannel, unpinChannel } from '$lib/socket';
	import { _ } from '$lib/i18n';
	import { isMobile } from '$lib/layoutStoreStates';
	import { showToast } from '$lib/toast';
	import { pasteTable } from '$lib/tablePaste';
	import { appendHandoffText, composerHandoff, dismissComposerHandoff, takeComposerHandoff } from '$lib/composerHandoff';
import { addQuickReactionCustomEmojiId } from '$lib/quickReactions';
import type { MediaAlbum } from '$lib/api';
	import { getMatchingCommands, type Command } from '$lib/commands';
	import { authSessionGeneration, getAuthToken } from '$lib/authSession';
	import { getServerUrl } from '$lib/serverUrl';
	import { composerEnhancementSettingsStore, splitMessageForSending } from '$lib/composerEnhancements';
	import { gifCaptionerSettingsStore } from '$lib/gifCaptionerSettings';
	import { previewUnicodeEmojiConversion, unicodeEmojiSettingsStore } from '$lib/unicodeEmojis';
	import { nextStandardShortcode, standardEmoji, suggestStandardEmoji } from '$lib/emojiShortcodes';
	import { placeRegistry } from '$lib/placeStore';
	import { loadPlaceRegistry, rebaseMessageEntitiesForText, reconcileMessageEntities, splitEntitiesForChunks } from '$lib/placeRegistry';
	import { createDM, dmPanelSignal, getDMChannelIdForUser, serverMembers } from '$lib/socket';
	import { openFullMapTab } from '$lib/mapWorkspace';
	import { openModelViewportSurface } from '$lib/modelViewportTab';
	import { openReaderSurface } from '$lib/readerWorkspace';
	import { pushLocalDirectionsCard } from '$lib/directionsAssist';
	import AudioRecorder from '../AudioRecorder.svelte';
	import CameraCapture from '../CameraCapture.svelte';
	import CommandPalette from '../CommandPalette.svelte';
	import { executeChatCommand } from './commandExecutor';
	import EditReplyStatus from './EditReplyStatus.svelte';
	import { buildDefaultUploadAlbumName, buildPreviewEntries, enforcePreviewBudget, formatFileMb, getMediaAlbumScope, isAlbumEligibleFile, revokePreviewUrl } from './fileHandlers';
	import FileUploadPreview from './FileUploadPreview.svelte';
	import MentionSuggestions from './MentionSuggestions.svelte';
	import EmojiSuggestions from './EmojiSuggestions.svelte';
	import { applyMentionToInput, computeMentionSuggestions, mentionDirectory, referenceSectionsNeeded } from './mentionSuggestions';
	import { loadReferences } from '$lib/referenceSources';
	import { loadSharedGamesForMentions } from '$lib/games/mentions';
	import type { GameSelection } from '$lib/games/model';
	import { checkSendBurst, detectMessageKind, processAttachmentCaption, processOutgoingText } from './messageSend';
	import { orchestrateUpload } from './uploadOrchestrator';
	import { createArrivalRun } from '$lib/uploadArrival/run';
	import { mayGetSmallCopy } from './smallCopy';
	import { sharedIntoRoom, takeSharedIntoRoom, type SharedIntoRoom } from '$lib/share/sharedIntoRoom';
	import { isAndroidApp, pickAndroidMedia } from '$lib/share/androidShare';
	import VideoCompressionController from './VideoCompressionController.svelte';
	import type { MediaAlbumScopeType } from '$lib/api';
	import type { FilePreview } from './fileHandlers';
	import type { MentionSuggestion } from './types';
	import type { E2eeRoomStatus } from '$lib/e2ee';
	import Icon from '../ui/Icon.svelte';
	import Menu from '../ui/Menu.svelte';
	import Tooltip from '../ui/Tooltip.svelte';
	import PrivacyBadge from '../PrivacyBadge.svelte';
	import type { MenuEntry } from '../context-menu/ContextMenu.svelte';
	import { stageAiNotice, stagePrivacySummary } from './ChatHeader.svelte';
	import { cachedE2eeStatus, refreshE2eeStatus } from '$lib/dm/dmE2eeState';
	import { isPrivateConversationType, privacyStateFor, type PrivacyPolicy } from '$lib/privacy/privacyState';
	import { currentSavedServer } from '$lib/savedServers';
	import { getSocket } from '$lib/socket';
	import { composerAiSpaceWords, composerChannelType, composerFieldLabel, composerPostingBlocked, composerPrivacyInput, composerReadsRoomStatus, composerRetention, composerRoomFact, holdComposerColophon } from './composerPrivacy';
	import { watchComposerRoomStatus, type RoomStatusSocket, type RoomStatusWatch } from './composerRoomStatus';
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
		composerVisible?: boolean;
		isTextareaFocused?: boolean;
		onExecuteCommand: (cmd: string) => Promise<void>;
		onOpenPaymentSheet: (prefill?: { amountInput?: string; description?: string; customerRef?: string }) => void;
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
		composerVisible = $bindable(true),
		isTextareaFocused = $bindable(false),
		onExecuteCommand,
		onOpenPaymentSheet
	}: Props = $props();

	const dispatch = createEventDispatcher();
	type SendChatMessage = (
		channelId: string,
		text: string,
		type: string,
		opts?: Record<string, unknown>
	) => void | Promise<{ ok: boolean; reason?: string } | void>;
	const sendChatMessage = sendMessage as unknown as SendChatMessage;
	const resolveDmChannelId = "" as unknown as (u: User | null, t: User) => string;
	const openExistingDmSignal = dmPanelSignal as unknown as { set(v: { channelId: string; otherUser: User }): void };

	// Chat keys the composer by identity/channel. Capture ownership once; never
	// let a later channel selection redirect an upload or a split message.
	const draftChannel = untrack(() => channelId || get(currentChannel));
	const draftOwner = composerDrafts.open(draftChannel, captureGroupAccess(draftChannel), untrack(() => draftSurface));
	const restoredDraft = draftOwner.initial;
	let mounted = true;
	let isSending = $state(draftOwner.isSending());
	let commandBusy = $state(false);
	const operationCurrent = () => mounted && draftOwner.current();
	let messageInput = $state(restoredDraft?.text || '');
	let gifCaptionInput = $state(restoredDraft?.gifCaption || '');
	let editingMessage: Message | null = $state(restoredDraft?.editing || null);
	let textareaElement: HTMLTextAreaElement = $state();
	let fileInput: HTMLInputElement = $state();
	let mediaInput: HTMLInputElement = $state();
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
	/** The stream scroller's scrollbar width, added to the field's right margin. */
	let streamScrollbar = $state(0);
	let showCommandPalette = $state(false);
	let commandPaletteSelectedIndex = $state(0);
	let commandPalette: CommandPalette = $state();
	let showMentionSuggestions = $state(false);
	let mentionSuggestions: MentionSuggestion[] = $state([]);
	let sharedGameMentions: GameSelection[] = $state([]);
	let gameMentionsLoading = false;
	let gameMentionsLoaded = false;
	let gameMentionsScope = '';
	function currentGameMentionsScope(): string {
		const server = getServerUrl();
		return `${server}|${$currentUser?.dbUserId || ''}|${authSessionGeneration(server)}`;
	}
	let mentionSelectedIndex = $state(0);
	let mentionTokenStart = -1;
	let mentionMenuContainer: HTMLElement | null = $state(null);
	let showEmojiSuggestions = $state(false);
	let emojiSuggestions: Emoji[] = $state([]);
	let emojiSuggestionSelectedIndex = $state(0);
	let composerEntities: MessageEntity[] = $state(restoredDraft?.entities || []);
	let previousComposerInput = restoredDraft?.text || '';
	let selectedFiles: File[] = $state(restoredDraft?.files || []);
	let filePreviews: FilePreview[] = $state(buildPreviewEntries(restoredDraft?.files || []));
	let markAsSpoiler = $state(restoredDraft?.spoiler || false);
	let createAlbumFromUpload = $state(restoredDraft?.createAlbum || false);
	let uploadAlbumName = $state(restoredDraft?.albumName || '');
	/** Existing album the upload should be added to (0 = create new). */
	let uploadTargetAlbumId = $state<number>(0);
	let uploadAlbums: MediaAlbum[] = $state([]);
	let uploadAlbumsLoadedForScope = $state('');
	let isUploading = $state(false);
	let uploadProgress = $state(0);
	let uploadStatusLabel = $state('');
	// Stop is offered while the bytes are still going up. It cancels the request in flight, posts
	// nothing and leaves the files selected; uploading them again continues a server-readable upload
	// from the bytes the server already holds (uploadResumable keeps its resume hint).
	let uploadStop: AbortController | null = null;
	let uploadStopState: 'none' | 'ready' | 'stopping' = $state('none');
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
	let writeUpperCaseEnabled = $derived(composerSettings.writeUpperCaseEnabled);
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
	/** An Announcement channel for somebody who is not staff: a sentence instead of the field. */
	const postingBlocked = $derived(composerPostingBlocked(roomType, $currentUser?.highestRole));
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
	const privacyInput = $derived(composerPrivacyInput({ channelType: roomType, encryptSend, hostStatus: e2eeStatus, ownStatus, hostGaveStatus }));
	// Previews tell the server operator something about photos in an encrypted conversation: said before they are sent.
	const photoPreviewNotice = $derived(privacyStateFor(privacyInput) === 'experimental-encryption' && selectedFiles.some(mayGetSmallCopy));
	// A DM or group in the channel stream: on desktop the masthead's seal chip already says how
	// long it is kept (ChatHeader), so the colophon does not say it again.
	const mastheadSaysRetention = $derived(inConversation && !hostGaveStatus && !$isMobile);
	const keptSource = $derived(composerRetention(retention, $stagePrivacySummary, effectiveChannel, { mastheadSaysIt: mastheadSaysRetention }));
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
	// will do ("Upload 3 files") instead of the message it would otherwise send.
	const sendLabel = $derived(selectedFiles.length === 1 ? $_('chat.upload.upload_files_one', { values: { count: 1 } }) : selectedFiles.length > 1 ? $_('chat.upload.upload_files_many', { values: { count: selectedFiles.length } }) : $_('chat.compose.send_message'));
	const canCapture = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
	const attachItems = $derived.by<MenuEntry[]>(() => {
		const items: MenuEntry[] = [{ id: 'file', label: $_('chat.compose.upload_file'), icon: 'upload', onSelect: () => fileInput?.click() }];
		// On a phone, pictures and videos first, in the phone's own picker: a grid, several at once, no permission.
		if ($isMobile) items.unshift({ id: 'gallery', label: $_('chat.compose.photos_videos'), icon: 'image', onSelect: () => void openGallery() });
		if (canCapture) {
			items.push({ id: 'photo', label: $_('chat.compose.take_photo'), icon: 'image', onSelect: () => { showCameraCapture = true; } });
			items.push({ id: 'audio', label: $_('chat.compose.record_audio'), icon: 'mic', onSelect: () => { showAudioRecorder = true; } });
		}
		// Phones have no emoji key in the field (the keyboard has emoji); the picker's GIFs stay here.
		// Opened after the click that chose it, so the outside-click close does not catch that click.
		if ($isMobile) items.push({ id: 'emoji', label: $_('chat.compose.add_emoji'), icon: 'smile', onSelect: () => { setTimeout(openEmojiPicker, 0); } });
		if (paymentButtonEnabled) {
			items.push({ id: 'payment-sep', type: 'separator' });
			items.push({ id: 'payment', label: $_('chat_composer.create_payment_request'), icon: 'transfers', onSelect: () => onOpenPaymentSheet() });
		}
		return items;
	});
	function openEmojiPicker(): void {
		showEmojiPicker = true;
		showMediaMenu = false;
		ensureEmojiPickerLoaded();
	}
	let composerCharCounterWarn = $derived(composerInputMaxLength > 0 && composerCharCount / composerInputMaxLength >= 0.9);
	let gifCaptionDraftLength = $derived(gifCaptionInput.trim().length);
	let gifCaptionDraftWarn = $derived(gifCaptionDraftLength > 0 && gifCaptionDraftLength / MAX_GIF_CAPTION_LENGTH >= 0.9);
	let albumEligibleSelection = $derived(selectedFiles.length > 1 && selectedFiles.every(isAlbumEligibleFile));
	$effect(() => {
		if (!albumEligibleSelection && createAlbumFromUpload) { createAlbumFromUpload = false; uploadAlbumName = ''; }
	});
	$effect(() => { const p = previewUnicodeEmojiConversion(messageInput, $emojis as unknown as Emoji[]); unicodeComposerPreview = p.convertedText; unicodeComposerPreviewTokens = p.convertedTokens; });
	$effect(() => { const p = previewUnicodeEmojiConversion(gifCaptionInput, $emojis as unknown as Emoji[]); unicodeGifCaptionPreview = p.convertedText; unicodeGifCaptionPreviewTokens = p.convertedTokens; });

	function snapshotDraft(): ComposerDraft {
		// Svelte's snapshot structured-clones Files. Keep these immutable browser
		// objects by reference so a send can identify exactly which selection it
		// consumed across snapshots/remounts (and retain compression metadata).
		return { ...$state.snapshot({ text: messageInput, gifCaption: gifCaptionInput, entities: composerEntities,
			spoiler: markAsSpoiler, createAlbum: createAlbumFromUpload,
			albumName: uploadAlbumName, reply: replyingTo, editing: editingMessage }), files: [...selectedFiles] };
	}
	function applySettledDraft(next: ComposerDraft): void {
		if (selectedFiles.length !== next.files.length || selectedFiles.some((file, i) => file !== next.files[i])) {
			for (const preview of filePreviews) {
				revokePreviewUrl(preview.preview);
				if (!next.files.includes(preview.file)) videoCompressionController?.deleteCompressionMetadata(preview.file);
			}
			selectedFiles = next.files;
			filePreviews = buildPreviewEntries(next.files);
		}
		messageInput = next.text; gifCaptionInput = next.gifCaption; composerEntities = next.entities;
		previousComposerInput = next.text; replyingTo = next.reply; markAsSpoiler = next.spoiler;
		createAlbumFromUpload = next.createAlbum; uploadAlbumName = next.albumName;
		if (next.editing?.id !== editingMessage?.id) editingMessage = next.editing;
	}

	export function focus(): void { textareaElement?.focus(); }
	// "Discuss in chat" of a document: its reference goes into the box of that room, and is not sent.
	$effect(() => {
		const waiting = $composerHandoff;
		if (!waiting || waiting.channelId !== effectiveChannel || postingBlocked || editingMessage) return;
		untrack(() => {
			const next = appendHandoffText(messageInput, waiting.text, composerInputMaxLength ?? 0);
			if (next === null) { dismissComposerHandoff(waiting.id); showToast($_('chat_composer.reference_too_long'), 'error'); return; }
			if (takeComposerHandoff(waiting.id, effectiveChannel) === null) return;
			composerEntities = reconcileMessageEntities(messageInput, next, composerEntities);
			messageInput = next; previousComposerInput = next;
			textareaElement?.focus();
		});
	});
	export function handleCommandPaletteKeyDown(key: string): boolean { return commandPalette?.handleKeyDown(key) || false; }
	// Files are sent with the send key or Enter, so staging them puts the cursor in the field: a
	// caption can be typed and Enter sends. Not on phones, where focus would raise the keyboard.
	export async function receiveFiles(files: File[], mode: 'replace' | 'append'): Promise<void> { if (postingBlocked) return; const prepared = await prepareIncomingFiles(files); if (!operationCurrent() || prepared.length === 0) return; applySelectedFiles(prepared, mode); if (!$isMobile) textareaElement?.focus(); }
	export function insertQuickMention(username: string): void { if (postingBlocked) return; const token = `@${username}`; const needsSpace = messageInput.length > 0 && !/\s$/.test(messageInput); const next = needsSpace ? `${messageInput} ${token} ` : `${token} `; composerEntities = reconcileMessageEntities(messageInput, next, composerEntities); messageInput = next; previousComposerInput = messageInput; showMentionSuggestions = false; textareaElement?.focus(); }
	export function startEditingLastMessage(): void { if (postingBlocked) return; const messages = $channelMessages[effectiveChannel] || []; // A message carries the author's socket id or "user-<dbId>" (history loaded after a channel switch uses the latter), so use the same test the message list does.
		const userMessages = messages.filter((m: Message) => isOwnMessage(m, $currentUser)); if (userMessages.length > 0) { const last = userMessages[userMessages.length - 1]; editingMessage = last; messageInput = last.text; composerEntities = []; previousComposerInput = messageInput; } }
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
	/** `:joy:` becomes 😂 as soon as it is finished, also in pasted text. */
	function replaceStandardShortcodes(): void {
		const before = messageInput;
		let caret = textareaElement?.selectionStart ?? before.length;
		for (let found = nextStandardShortcode(messageInput); found; found = nextStandardShortcode(messageInput)) {
			const next = `${messageInput.slice(0, found.start)}${found.emoji}${messageInput.slice(found.end)}`;
			composerEntities = reconcileMessageEntities(messageInput, next, composerEntities);
			if (caret >= found.end) caret += found.emoji.length - (found.end - found.start);
			else if (caret > found.start) caret = found.start + found.emoji.length;
			messageInput = next;
		}
		if (messageInput === before) return;
		previousComposerInput = messageInput;
		if (textareaElement) {
			textareaElement.value = messageInput;
			textareaElement.setSelectionRange(caret, caret);
		}
	}
	function handleInputChange() {
		syncComposerEntities();
		replaceStandardShortcodes();
		if (gameMentionsScope !== currentGameMentionsScope()) {
			sharedGameMentions = [];
			gameMentionsLoaded = false;
		}
		if (messageInput.startsWith('/')) { showCommandPalette = getMatchingCommands(messageInput).length > 0; showMentionSuggestions = false; }
		else { showCommandPalette = false; const caret = textareaElement?.selectionStart ?? messageInput.length; if (!$placeRegistry.length) void loadPlaceRegistry(); if (/@game(?::[^\s]*)?$/i.test(messageInput.slice(0, caret))) void loadGameMentionChoices(); const result = computeMentionSuggestions(messageInput, caret, mentionDirectory(listedMembers($serverMembers as User[]), $users as User[]), $currentUser?.id, $placeRegistry, sharedGameMentions); if (result.show) { mentionTokenStart = result.tokenStart; mentionSuggestions = result.suggestions; mentionSelectedIndex = 0; showMentionSuggestions = true; } else showMentionSuggestions = false; updateEmojiSuggestions(caret); const needed = referenceSectionsNeeded(messageInput.slice(0, caret)); if (needed.length) void loadReferences(needed, showLoadedReferences); }
	}
	/** More rooms have answered: the open list grows, and the chosen row stays chosen. */
	function showLoadedReferences(): void {
		if (!operationCurrent() || !textareaElement || document.activeElement !== textareaElement) return;
		const caret = textareaElement.selectionStart ?? messageInput.length;
		if (!referenceSectionsNeeded(messageInput.slice(0, caret)).length) return;
		const result = computeMentionSuggestions(messageInput, caret, [], $currentUser?.id);
		if (!result.show) return;
		const chosen = showMentionSuggestions ? mentionSuggestions[mentionSelectedIndex]?.key : undefined;
		mentionTokenStart = result.tokenStart;
		mentionSuggestions = result.suggestions;
		mentionSelectedIndex = Math.max(0, result.suggestions.findIndex((suggestion) => suggestion.key === chosen));
		showMentionSuggestions = true;
	}
	async function loadGameMentionChoices(): Promise<void> {
		if (gameMentionsLoading || gameMentionsLoaded) return;
		gameMentionsLoading = true;
		const scope = currentGameMentionsScope();
		const games = await loadSharedGamesForMentions();
		gameMentionsLoading = false;
		if (!operationCurrent() || scope !== currentGameMentionsScope()) return;
		gameMentionsScope = scope;
		gameMentionsLoaded = true;
		sharedGameMentions = games;
		const caret = textareaElement?.selectionStart ?? messageInput.length;
		const result = computeMentionSuggestions(messageInput, caret, mentionDirectory(listedMembers($serverMembers as User[]), $users as User[]), $currentUser?.id, $placeRegistry, sharedGameMentions);
		if (result.show) { mentionTokenStart = result.tokenStart; mentionSuggestions = result.suggestions; mentionSelectedIndex = 0; showMentionSuggestions = true; }
	}
	function updateEmojiSuggestions(caret: number): void {
		const match = messageInput.slice(0, caret).match(/(^|\s):([\w+_-]*)$/);
		if (!match) { showEmojiSuggestions = false; emojiSuggestions = []; return; }
		const query = (match[2] || '').toLowerCase();
		const standard = suggestStandardEmoji(query, 8) as unknown as Emoji[];
		const custom = ($emojis as unknown as Emoji[]).filter((emoji) => (emoji.type || 'emoji') === 'emoji' && emoji.isCustom && !standardEmoji(emoji.name) && emoji.name.toLowerCase().startsWith(query));
		emojiSuggestions = [...standard, ...custom].slice(0, 12);
		emojiSuggestionSelectedIndex = 0;
		showEmojiSuggestions = emojiSuggestions.length > 0;
	}
	async function applyEmojiSuggestion(index: number): Promise<void> {
		const caret = textareaElement?.selectionStart ?? messageInput.length;
		const match = messageInput.slice(0, caret).match(/(^|\s):([\w+_-]*)$/);
		const emoji = emojiSuggestions[index];
		if (!match || !emoji) return;
		const start = caret - match[0].length + match[1].length;
		const put = `${standardEmoji(emoji.name) ?? `:${emoji.name}:`} `;
		const next = `${messageInput.slice(0, start)}${put}${messageInput.slice(caret)}`;
		composerEntities = reconcileMessageEntities(messageInput, next, composerEntities);
		messageInput = next;
		previousComposerInput = messageInput;
		showEmojiSuggestions = false;
		await tick();
		textareaElement?.focus();
		textareaElement?.setSelectionRange(start + put.length, start + put.length);
	}
	async function applyMentionSuggestion(index: number) {
		if (!textareaElement || index < 0 || index >= mentionSuggestions.length || mentionTokenStart < 0) return;
		const caret = textareaElement.selectionStart ?? messageInput.length;
		const chosen = mentionSuggestions[index];
		const applied = applyMentionToInput(messageInput, composerEntities, chosen, mentionTokenStart, caret);
		messageInput = applied.input;
		composerEntities = applied.entities;
		previousComposerInput = messageInput;
		showMentionSuggestions = false;
		mentionTokenStart = -1;
		await tick();
		textareaElement.focus();
		textareaElement.setSelectionRange(applied.cursor, applied.cursor);
		// The menu's row leads to the list it names.
		if (chosen.kind === 'reference_menu') handleInputChange();
	}
	function handleKeyDown(e: KeyboardEvent) {
		if (showEmojiSuggestions) {
			if (e.key === 'ArrowDown') { e.preventDefault(); emojiSuggestionSelectedIndex = (emojiSuggestionSelectedIndex + 1) % emojiSuggestions.length; return; }
			if (e.key === 'ArrowUp') { e.preventDefault(); emojiSuggestionSelectedIndex = (emojiSuggestionSelectedIndex - 1 + emojiSuggestions.length) % emojiSuggestions.length; return; }
			if (e.key === 'Tab') { e.preventDefault(); void applyEmojiSuggestion(emojiSuggestionSelectedIndex); return; }
			if (e.key === 'Escape') { e.preventDefault(); showEmojiSuggestions = false; return; }
		}
		if (showMentionSuggestions) {
			if (e.key === 'ArrowDown') { e.preventDefault(); mentionSelectedIndex = (mentionSelectedIndex + 1) % mentionSuggestions.length; return; }
			if (e.key === 'ArrowUp') { e.preventDefault(); mentionSelectedIndex = (mentionSelectedIndex - 1 + mentionSuggestions.length) % mentionSuggestions.length; return; }
			if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); void applyMentionSuggestion(mentionSelectedIndex); return; }
			if (e.key === 'Escape') { e.preventDefault(); showMentionSuggestions = false; return; }
		}
		if (showCommandPalette) { const handled = commandPalette?.handleKeyDown(e.key); if (handled) { e.preventDefault(); return; } }
		if (e.key === 'ArrowUp' && !messageInput.trim() && !editingMessage) { e.preventDefault(); startEditingLastMessage(); }
		else if (e.key === 'Escape') { e.preventDefault(); if (showCommandPalette) showCommandPalette = false; else if (editingMessage) cancelEdit(); }
		else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSubmit(); }
	}
	function handleCommandSelect(command: Command) { messageInput = `/${command.name} `; resetComposerEntityState(); showCommandPalette = false; textareaElement?.focus(); }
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
	function resolveOutgoingAttachmentCaption(): string | null { if (!gifCaptionerEnabled) return ''; const src = gifCaptionerDedicatedCaptionFieldEnabled ? gifCaptionInput : messageInput; return processAttachmentCaption(src, { maxLength: MAX_GIF_CAPTION_LENGTH, writeUpperCaseEnabled, unicodeEmojisEnabled, emojis: $emojis as unknown as Emoji[] }); }
	function cancelEdit() { editingMessage = null; messageInput = ''; resetComposerEntityState(); if (textareaElement) textareaElement.style.height = 'auto'; }
	function cancelReply() { replyingTo = null; }
	function clearAfterSend() { messageInput = ''; resetComposerEntityState(); showMentionSuggestions = false; showMediaMenu = false; sendCooldownMessage = ''; sendTyping(false, effectiveChannel); if (typingTimeout) clearTimeout(typingTimeout); if (textareaElement) textareaElement.style.height = 'auto'; textareaElement?.focus(); }
	async function handleSubmit() {
		if (isSending || commandBusy || isUploading || !operationCurrent()) return;
		const hasFiles = selectedFiles.length > 0;
		const hasText = Boolean(messageInput.trim());
		if (!hasFiles && !hasText) return;
		if (sendCooldownUntil > Date.now()) {
			sendCooldownMessage = SEND_COOLDOWN_WORDS;
			return;
		}
		if (hasFiles) {
			void uploadSelectedFiles();
			return;
		}
		if (editingMessage) {
			editMessage(effectiveChannel, editingMessage.id, messageInput.trim());
			editingMessage = null;
			clearAfterSend();
			return;
		}

		const processed = processOutgoingText(messageInput.trim(), {
			writeUpperCaseEnabled,
			unicodeEmojisEnabled,
			emojis: $emojis as unknown as Emoji[]
		});
		if (processed.blocked) {
			showToast(processed.reason, 'warning');
			return;
		}
		if (!processed.text) {
			showToast($_('chat_composer.empty_after_processing'), 'warning');
			return;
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
			return;
		}

		if (processed.text.startsWith('/')) {
			const inputAtSubmit = messageInput;
			commandBusy = true;
			try {
				await onExecuteCommand(processed.text);
				if (operationCurrent() && messageInput === inputAtSubmit) clearAfterSend();
			} catch (error) {
				if (operationCurrent()) showToast(error instanceof Error ? error.message : $_('chat_composer.command_not_sent'), 'error');
			} finally {
				commandBusy = false;
			}
			return;
		}

		if (!effectiveChannel) {
			showToast($_('chat_composer.no_channel_selected'), 'error');
			return;
		}

		const normalizedEntities = resolveOutgoingPlaceEntities(processed.text);
		const replyId = replyingTo?.id;
		const spoiler = markAsSpoiler;

		const payloads: Array<{ text: string; type: string; opts: Record<string, unknown> }> = [];
		if (splitLargeMessagesEnabled && processed.text.length > splitLargeMessagesChunkSize) {
			const chunks = splitMessageForSending(processed.text, splitLargeMessagesChunkSize);
			if (chunks.length === 0) {
				showToast($_('chat_composer.unable_split'), 'error');
				return;
			}
			const chunkEntities = splitEntitiesForChunks(processed.text, chunks, normalizedEntities);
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
			const kind = detectMessageKind(processed.text, $emojis as unknown as Emoji[]);
			if (kind.type === 'emoji') {
				payloads.push({
					text: processed.text,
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
					text: processed.text,
					type: 'text',
					opts: {
						replyTo: replyId,
						isSpoiler: spoiler,
						entities: normalizedEntities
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
					const clearSpoiler = remaining.length === 0 && !channelForceSpoiler;
					transaction.settle(draft => settleComposerText(draft, { expectedText, text, entities, replyId, spoiler, clearSpoiler }));
					pendingText = text;
				}
			});
			if (!operationCurrent()) return;
			if (result.reason) {
				showToast(result.sent > 0 ? $_('chat_composer.sent_partial', { values: { sent: result.sent, total: payloads.length } }) : $_('chat_composer.message_not_sent'), 'error');
			} else if (!messageInput) {
				showMentionSuggestions = false; showMediaMenu = false; sendCooldownMessage = '';
				sendTyping(false, draftChannel);
				if (typingTimeout) clearTimeout(typingTimeout);
				textareaElement?.focus();
			}
		} finally { transaction.finish(); recheckRoomPrivacy(); }
	}
	async function handleGifSelect(event: CustomEvent<string>) {
		if (isSending || isUploading || !operationCurrent()) return;
		const submittedInput = messageInput;
		const submittedCaption = gifCaptionInput;
		const caption = resolveOutgoingAttachmentCaption();
		if (caption === null) return;
		if (!effectiveChannel) {
			showToast($_('chat_composer.no_channel_selected'), 'error');
			return;
		}
		const submittedReplyId = replyingTo?.id;
		const submittedSpoiler = markAsSpoiler;
		const dedicatedCaption = gifCaptionerDedicatedCaptionFieldEnabled;
		draftOwner.save(snapshotDraft());
		const transaction = draftOwner.beginSend();
		if (!transaction) return;
		try {
		const result = await sendComposerBatch({
			payloads: [event.detail], canContinue: operationCurrent,
			send: gifUrl => sendChatMessage(draftChannel, caption, 'gif', {
				gifUrl,
				replyTo: submittedReplyId,
				isSpoiler: submittedSpoiler,
				entities: resolveOutgoingPlaceEntities(caption)
			}),
			accepted: () => transaction.settle(draft => {
				if (draft.text !== submittedInput || draft.gifCaption !== submittedCaption) return draft;
				return { ...draft, text: dedicatedCaption ? draft.text : '', gifCaption: dedicatedCaption ? '' : draft.gifCaption,
					entities: dedicatedCaption ? draft.entities : [],
					reply: draft.reply?.id === submittedReplyId ? null : draft.reply,
					spoiler: !channelForceSpoiler && draft.spoiler === submittedSpoiler ? false : draft.spoiler };
			})
		});
		if (!operationCurrent()) return;
		if (result.reason) { showToast($_('chat_composer.gif_not_sent'), 'error'); return; }
		showMentionSuggestions = false;
		showEmojiPicker = false;
		showMediaMenu = false;
		sendTyping(false, effectiveChannel);
		if (typingTimeout) clearTimeout(typingTimeout);
		if (textareaElement) textareaElement.style.height = 'auto';
		textareaElement?.focus();
		} finally { transaction.finish(); recheckRoomPrivacy(); }
	}
	function handleEmojiSelect(event: CustomEvent<{ emoji: Emoji }>) {
		const { emoji } = event.detail;
		showEmojiPicker = false;
		showMediaMenu = false;
		// Remember this emoji for the quick-reaction strip on every message,
		// not just the current one (Discord-style recency, cap 12).
		try {
			addQuickReactionCustomEmojiId(emoji.id);
		} catch {
			// best-effort; recency memory must never block inserting the emoji
		}
		// A standard emoji goes in as itself, so everybody sees it, also where its picture is missing.
		const token = (emoji.isCustom || emoji.type === 'sticker' ? undefined : standardEmoji(emoji.name)) ?? `:${emoji.name}:`;
		const needsSpace = messageInput.length > 0 && !/\s$/.test(messageInput);
		const next = needsSpace ? `${messageInput} ${token}` : `${messageInput}${token}`;
		composerEntities = reconcileMessageEntities(messageInput, next, composerEntities);
		messageInput = next;
		previousComposerInput = messageInput;
		textareaElement?.focus();
	}
	function clearFilePreviews(): void { videoCompressionController?.clearCompressionMetadata(filePreviews.map(i => i.file)); for (const item of filePreviews) revokePreviewUrl(item.preview); filePreviews = []; selectedFiles = []; createAlbumFromUpload = false; uploadAlbumName = ''; }
	function applySelectedFiles(files: File[], mode: 'replace' | 'append'): void { if (mode === 'replace') { clearFilePreviews(); selectedFiles = files; filePreviews = buildPreviewEntries(files); } else { selectedFiles = [...selectedFiles, ...files]; filePreviews = [...filePreviews, ...buildPreviewEntries(files)]; } const b = enforcePreviewBudget(filePreviews, selectedFiles, MAX_FILE_PREVIEW_IMAGES); filePreviews = b.previews; selectedFiles = b.files; if (b.dropped > 0) showToast($_('chat_composer.pictures_left_out', { values: { max: MAX_FILE_PREVIEW_IMAGES, count: b.dropped } }), 'warning'); }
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
	function removeFile(index: number) { const removed = filePreviews[index]; revokePreviewUrl(removed?.preview); if (removed?.file) videoCompressionController?.deleteCompressionMetadata(removed.file); selectedFiles = selectedFiles.filter((_, i) => i !== index); filePreviews = filePreviews.filter((_, i) => i !== index); }
	function handleAlbumUploadToggle(checked: boolean): void { createAlbumFromUpload = checked; if (!checked) { uploadAlbumName = ''; uploadTargetAlbumId = 0; return; } if (!uploadAlbumName.trim()) uploadAlbumName = buildDefaultUploadAlbumName($channels.find(ch => ch.id === effectiveChannel)?.name || effectiveChannel, messageInput); void loadUploadAlbums(); }
	async function loadUploadAlbums(): Promise<void> {
		const activeChannel = $channels.find(ch => ch.id === effectiveChannel);
		if (!activeChannel || !getAuthToken()) return;
		const scopeType = (activeChannel.type === 'dm' || activeChannel.type === 'group' ? 'dm' : 'channel') as any;
		const scopeId = activeChannel.id;
		const scopeKey = `${scopeType}:${scopeId}`;
		if (uploadAlbumsLoadedForScope === scopeKey) return;
		try {
			const { listMediaAlbums } = await import('$lib/api');
			const token = getAuthToken();
			if (!token) return;
			uploadAlbums = await listMediaAlbums(token, scopeType, scopeId, 100);
			uploadAlbumsLoadedForScope = scopeKey;
		} catch {
			uploadAlbums = [];
		}
	}
	async function uploadSelectedFiles() {
		if (selectedFiles.length === 0 || isUploading || isSending || !operationCurrent()) return;
		const submitted = snapshotDraft();
		const activeChannel = $channels.find(ch => ch.id === effectiveChannel);
		const dmOtherUser = activeChannel?.type === 'dm' ? getDMOtherUser(activeChannel, $currentUser, $userLookup) : null;
		const dmOtherDbUserId = typeof dmOtherUser?.dbUserId === 'number' ? dmOtherUser.dbUserId : null;
		const authToken = getAuthToken();
		const albumScope = createAlbumFromUpload ? getMediaAlbumScope(activeChannel as {type:string; id:string} | undefined) : null;
		if (createAlbumFromUpload && !authToken) { showToast($_('chat_composer.album_sign_in'), 'warning'); return; }
		if (createAlbumFromUpload && !albumScope) { showToast($_('chat_composer.album_scope'), 'error'); return; }
		isUploading = true;
		uploadStatusLabel = get(_)('chat.upload.uploading');
		uploadProgress = 0;
		arrival.start(submitted.files);
		const stop = new AbortController();
		uploadStop = stop; uploadStopState = 'ready';
		const uploadCurrent = () => operationCurrent() && !stop.signal.aborted;
		try {
			const captionEntities = resolveOutgoingPlaceEntities(messageInput.trim());
			const spec = await orchestrateUpload({ files: submitted.files, channelId: draftChannel, channelType: activeChannel?.type || 'channel', dmChannelId: activeChannel?.type === 'dm' ? activeChannel.id : undefined, dmOtherDbUserId, authToken, messageInput: submitted.text.trim(), replyToId: submitted.reply?.id, markAsSpoiler: submitted.spoiler, captionEntities, createAlbum: submitted.createAlbum, albumName: submitted.albumName, albumScopeType: (albumScope?.scopeType ?? null) as any, albumScopeId: albumScope?.scopeId ?? null, targetAlbumId: uploadTargetAlbumId > 0 ? uploadTargetAlbumId : null, getCompressionMetadata: f => videoCompressionController?.getCompressionMetadata(f), onProgress: (pct, exact) => { uploadProgress = pct; arrival.progress(exact); }, isCurrent: uploadCurrent, signal: stop.signal });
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
					send: payload => sendChatMessage(draftChannel, payload.text, payload.type, payload.options),
					accepted: () => transaction.settle(draft => settleComposerUpload(draft, submitted, !channelForceSpoiler)) });
				if (!operationCurrent()) return;
				if (result.reason) {
					showToast($_('chat_composer.uploaded_not_sent'), 'error');
					return;
				}
				// Files chosen meanwhile are waiting in their card: then there is no room to linger.
				if (filePreviews.length === 0) arrival.accept(sendingBox?.offsetHeight ?? 0);
				textareaElement?.focus();
			} finally { transaction.finish(); recheckRoomPrivacy(); }
		} catch (error) {
			if (!operationCurrent()) { /* the editor left: its upload ends without a word */ }
			else if (stop.signal.aborted) { showToast($_('chat_composer.upload_stopped'), 'info'); if (!$isMobile) textareaElement?.focus(); }
			else { console.error('Upload error:', error); showToast($_('chat_composer.upload_failed'), 'error'); }
		} finally { isUploading = false; uploadStop = null; uploadStopState = 'none'; uploadStatusLabel = ''; uploadProgress = 0; arrival.over(); }
	}
	function stopUpload(): void { if (!uploadStop || uploadStopState !== 'ready') return; uploadStopState = 'stopping'; uploadStatusLabel = get(_)('chat.upload.stopping'); arrival.stopping(); uploadStop.abort(); }
	async function handlePhotoCapture(event: CustomEvent<Blob>) { const blob = event.detail; const file = new File([blob], `photo-${Date.now()}.jpg`, { type: 'image/jpeg' }); if (file.size > 10 * 1024 * 1024) { showToast($_('chat_composer.photo_too_large'), 'error'); return; } clearFilePreviews(); selectedFiles = [file]; filePreviews = buildPreviewEntries([file]); await uploadSelectedFiles(); showCameraCapture = false; showMediaMenu = false; }
	async function handleAudioSend(event: CustomEvent<Blob>) { const blob = event.detail; const ext = blob.type.includes('webm') ? 'weba' : 'm4a'; const file = new File([blob], `audio-${Date.now()}.${ext}`, { type: blob.type }); if (file.size > 10 * 1024 * 1024) { showToast($_('chat_composer.audio_too_large'), 'error'); return; } clearFilePreviews(); selectedFiles = [file]; filePreviews = buildPreviewEntries([file]); await uploadSelectedFiles(); showAudioRecorder = false; showMediaMenu = false; }
	function ensureEmojiPickerLoaded(): void { if (EmojiPickerComponent || emojiPickerLoadPromise) return; emojiPickerLoadFailed = false; emojiPickerLoadPromise = import('../EmojiPicker.svelte').then(mod => { EmojiPickerComponent = mod.default; }).catch(err => { console.error('Failed to load EmojiPicker:', err); emojiPickerLoadFailed = true; }).finally(() => { emojiPickerLoadPromise = null; }); }
	// The attach menu (ui/Menu) closes itself on an outside click, Esc or Tab.
	function handleGlobalClick(event: MouseEvent) { const target = event.target as Node | null; if (target && emojiPickerContainer?.contains(target)) return; if (target && mentionMenuContainer?.contains(target)) return; showEmojiPicker = false; showMentionSuggestions = false;
		// The inline :emoji suggestions and the /command list also close on a click anywhere except the text field or their own list; they used to stay open, with their buttons, after clicking off.
		const inField = !!target && (textareaElement?.contains(target) || !!(target as Element).closest?.('.emoji-suggestions, .command-palette'));
		if (!inField) { showEmojiSuggestions = false; showCommandPalette = false; } }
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
	// scrollbar included) and keep its newest message in view while the field grows.
	function trackStream(): () => void {
		const root = composerRoot;
		const scroller = streamScrollerFor(root);
		if (!root || !scroller || typeof ResizeObserver === 'undefined') return () => {};
		let height = root.offsetHeight;
		const measure = () => { streamScrollbar = streamScrollbarInset(scroller); };
		const observer = new ResizeObserver((entries) => {
			for (const entry of entries) {
				if (entry.target !== root) continue;
				const next = root.offsetHeight;
				followStreamBottom(scroller, next - height);
				height = next;
			}
			measure();
		});
		observer.observe(root);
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
<div class="composer" class:composer--hidden={$isMobile && !composerVisible} bind:this={composerRoot} style:--composer-scrollbar={streamScrollbar > 0 ? `${streamScrollbar}px` : null}>
	<div class="composer__page">
		{#if postingBlocked}
		<p class="composer__notice"><Icon name="info" size={14} /><span>{$_('chat.compose.announcement_staff_only')}</span></p>
		{:else}
		{#if showEmojiPicker}
			<!-- Anchored inside the page (position: relative) as an overlay popover, like the
				 mention suggestions, so opening it never pushes the message list. -->
			<div class="emoji-picker-container" bind:this={emojiPickerContainer}>
				{#if EmojiPickerComponent}
					<EmojiPickerComponent on:select={handleEmojiSelect} on:gif={handleGifSelect} on:close={() => (showEmojiPicker = false)} />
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
		{#if showMentionSuggestions && mentionSuggestions.length > 0}<MentionSuggestions suggestions={mentionSuggestions} selectedIndex={mentionSelectedIndex} bind:container={mentionMenuContainer} onApply={applyMentionSuggestion} />{/if}
		{#if showEmojiSuggestions}<EmojiSuggestions suggestions={emojiSuggestions} selectedIndex={emojiSuggestionSelectedIndex} onApply={applyEmojiSuggestion} />{/if}
		<EditReplyStatus {editingMessage} {replyingTo} onCancelEdit={cancelEdit} onCancelReply={cancelReply} />
		{#if filePreviews.length > 0 && !isUploading}<FileUploadPreview {filePreviews} bind:markAsSpoiler spoilerLocked={channelForceSpoiler} {albumEligibleSelection} {createAlbumFromUpload} bind:uploadAlbumName albums={uploadAlbums} bind:targetAlbumId={uploadTargetAlbumId} onAlbumTargetChange={(id) => (uploadTargetAlbumId = id)} buildDefaultUploadAlbumName={() => buildDefaultUploadAlbumName($channels.find(ch => ch.id === effectiveChannel)?.name || effectiveChannel, messageInput)} onAlbumUploadToggle={handleAlbumUploadToggle} onCancelUpload={clearFilePreviews} onRemoveFile={removeFile} />{/if}
		{#if photoPreviewNotice && !isUploading}<p class="composer__notice" data-photo-preview-notice><Icon name="info" size={14} /><span>{$_('chat.compose.photo_preview_notice')}</span></p>{/if}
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
		<input type="file" bind:this={mediaInput} accept="image/*,video/*" onchange={handleFileSelect} multiple hidden data-media-input />
		{#if sendCooldownMessage}<div class="composer__notice" role="status" aria-live="polite"><Icon name="clock" size={14} /><span>{sendCooldownMessage}</span></div>{/if}
		{#if unicodeEmojisEnabled && unicodeComposerPreviewTokens > 0 && unicodeComposerPreview !== messageInput}<div class="composer__aside unicode-conversion-hint">{$_('chat_composer.unicode_preview', { values: { text: unicodeComposerPreview } })}</div>{/if}
		{#if gifCaptionerEnabled && gifCaptionerDedicatedCaptionFieldEnabled}<div class="gif-caption-draft-row"><input type="text" class="w-field gif-caption-draft-input" bind:value={gifCaptionInput} maxlength={MAX_GIF_CAPTION_LENGTH} placeholder={$_('chat_composer.gif_caption_placeholder')} aria-label={$_('chat_composer.gif_caption_label')} /><span class="gif-caption-draft-count" class:warn={gifCaptionDraftWarn}>{gifCaptionDraftLength} / {MAX_GIF_CAPTION_LENGTH}</span></div>{#if unicodeEmojisEnabled && unicodeGifCaptionPreviewTokens > 0 && unicodeGifCaptionPreview !== gifCaptionInput}<div class="composer__aside unicode-conversion-hint">{$_('chat_composer.gif_caption_preview', { values: { text: unicodeGifCaptionPreview } })}</div>{/if}{/if}
		<div class="composer__field" data-toast-anchor>
			<CommandPalette bind:this={commandPalette} bind:input={messageInput} bind:isVisible={showCommandPalette} bind:selectedIndex={commandPaletteSelectedIndex} onSelect={handleCommandSelect} />
			<textarea class="composer__input" bind:this={textareaElement} bind:value={messageInput} onpaste={handlePaste} oninput={() => { handleInput(); handleInputChange(); }} onkeydown={handleKeyDown} onfocus={() => { isTextareaFocused = true; composerVisible = true; recheckRoomPrivacy(); }} onblur={() => { isTextareaFocused = false; }} placeholder={fieldLabel} aria-label={fieldLabel} aria-describedby={showColophon && newlineHintShown ? hintId : undefined} maxlength={composerInputMaxLength} spellcheck={composerSpellcheckEnabled} enterkeyhint="send" rows="1"></textarea>
			{#if composerCharCounterEnabled && composerCharCounterVisible}<span class="composer__counter" class:composer__counter--warn={composerCharCounterWarn}>{composerCharCount} / {composerInputMaxLength}</span>{/if}
			<div class="composer__tools">
				<Tooltip text={$_('chat.compose.attach')}>
					<Menu
						items={attachItems}
						label={$_('chat.compose.add_media')}
						triggerLabel={$_('chat.compose.attach')}
						class="w-ibtn composer__tool"
						align="end"
						heading={$isMobile ? $_('chat.compose.add_media') : null}
						bind:open={showMediaMenu}
						onopenchange={(open) => { if (open) showEmojiPicker = false; }}
					>
						<Icon name="clip" />
					</Menu>
				</Tooltip>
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
						onclick={() => { if (sendReady) void handleSubmit(); }}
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
