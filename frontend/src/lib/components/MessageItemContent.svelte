<script lang="ts">
	import { profileDecorationsVisible } from '$lib/profileAppearance';
	import ProfileDecoration from '$lib/components/ProfileDecoration.svelte';
	import ProfileMedia from '$lib/components/ProfileMedia.svelte';
	import type { Message, User, Emoji, FileAttachment, Channel } from '$lib/socket';
	import { _, currentLocale } from '$lib/i18n';
	import type { ChatFilterResult } from '$lib/chatEnhancements';
	import type { AnimationPassPreset } from '$lib/animationPass';
	import { formatTimestampForDisplay, isRenderableMessage } from '$lib/displayEnhancements';
	import { resolveUserDisplayColor } from '$lib/accessibility';
	import { longpress } from '$lib/actions/longpress';
	import MessageItemActions from './message/MessageItemActions.svelte';
	import { serverReadableActionBlock } from './message/messageListGuards';
	import { e2eeStatusRevision, roomContentKeepReason } from '$lib/dm/dmE2eeState';
	import MessageReplyPreview from './message/MessageReplyPreview.svelte';
	import MessageReactions from './message/MessageReactions.svelte';
	import { messageItemTransition } from './message/messageItemAnimation';
	import MessageHeader from './message/MessageHeader.svelte';
	import { accountOf, whoseAi } from '$lib/roomAiAccounts';
	import { isAiAuthor, roomAiListOf, wantAiAuthor } from '$lib/roomAiPlace';
	import MessageEditForm from './message/MessageEditForm.svelte';
	import MessagePersistenceRow from './message/MessagePersistenceRow.svelte';
	import MessageDeliveryRow from './message/MessageDeliveryRow.svelte';
	import MessageContent from './message/MessageContent.svelte';
	import { mediaUrl } from '$lib/mediaUrl';
	import { inkFor } from '$lib/theme/identity';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { isUnsentRow } from '$lib/messageStore';
	import { intoOwnBox, refusedEditActs, unsentActs } from '$lib/unsentActions';
	import type { RefusedEdit } from '$lib/messageEdits';
	import { pollAlone, pollIn } from '$lib/polls/block';
	import { isPollVote } from '$lib/polls/block';
	import { openPollMaker } from '$lib/polls/make';

	export let message: Message;
	export let messageDomId = '';
	$: notOnServer = isUnsentRow(message);
	const takeBack = intoOwnBox();
	export let author: User | undefined;
	export let displayUsername: string;
	export let replyToMsg: Message | undefined;
	export let quoteCanLoad = false;
	export let groupedWithPrevious: boolean;
	export let groupedWithNext: boolean;
	export let ownMessage: boolean;
	export let deletionLabel: string | null;
	/** Remaining share of retention life (1 -> 0); null when the room does not expire messages. */
	export let retentionLife: number | null = null;
	export let translatedText: string | undefined;
	export let translationLoading: boolean;
	export let translationSourceLang: string | undefined = undefined;
	export let translationError: string | undefined = undefined;
	export let filteredMessage: ChatFilterResult;
	export let shouldAnimateMessage: boolean;
	export let quickReactionEmojis: Emoji[];
	export let canReact = true;
	export let canPin = true;
	export let canEdit = true;
	export let canRespond = true;
	export let isPersonalPinned: boolean;
	export let messageAnimation: { enabled: boolean; preset: AnimationPassPreset; duration: number; distance: number };
	export let gifCaptionStyleClass: string;
	export let currentChannel: string;
	export let displayEnhancementSettingsStore: any;
	export let roleDefinitions: any[];
	export let channels: Channel[];
	export let currentUser: User | undefined;
	export let emojis: Emoji[];
	export let editingMessageId: string | null;
	export let editText: string;
	/** The last edit of this message, if the server did not take it. */
	export let refusedEdit: RefusedEdit | undefined = undefined;
	export let onEditAgain: (message: Message, words: string) => void = () => {};
	export let mobileActionsMessageId: string | null;
	export let albumAnnouncementUploadName: string | null;
	export let highlightedMessageId: string | null;
	export let messageText: string;
	export let deletionModeEnabled = false;
	export let canDeleteInDeletionMode = false;
	export let deletionModeDeleting = false;

	export let onReply: (message: Message) => void;
	export let onQuickMention: (message: Message) => void;
	export let onForward: (message: Message) => void = () => {};

	export let onContextMenu: (event: MouseEvent, message: Message) => void;
	export let onLongPress: (event: TouchEvent, message: Message) => void;
	export let onOpenReactionPicker: (event: MouseEvent, messageId: string) => void;
	export let onQuickReact: (messageId: string, emojiId: string) => void;
	export let onToggleReaction: (messageId: string, emojiId: string) => void;
	export let onJumpToMessage: (messageId: string) => void;
	export let onSaveEdit: (messageId: string, text: string) => Promise<boolean>;
	export let onCancelEdit: () => void;
	export let onEnlargeImage: (url: string, gallery?: string[]) => void;
	export let onEnlargeVideo: (url: string) => void;
	export let onImageContextMenu: (event: MouseEvent, message: Message) => void;
	export let onDownloadAttachment: (fileUrl: string, fileName: string, encryption?: any) => void;
	export let onOpenMapPanel: (placeId: string, options: any) => void;
	export let onOpenFullMapTab: (placeId: string, options: any) => void;
	export let onOpenPreferredMapSurface: (placeId: string, options: any) => void;
	export let onOpenDirectionsExternal: (url?: string) => void;
	export let onTriggerAlbumUpload: (meta: any, message?: Message) => void;
	export let onHandleAlbumActivate: (meta: any, hasFiles: boolean, message?: Message) => void;
	export let onOpenAlbumPanel: () => void;
	export let onOpenAlbumPreview: (message: Message, fileAttachment: FileAttachment) => void;
	export let onHandleUtilityPinToggle: (message: Message) => void;
	export let onHandleUtilityEdit: (message: Message) => void;
	export let onHandleMarkdownContentClick: (event: MouseEvent) => void;
	export let onDeletionModeDelete: (message: Message) => void | Promise<void> = () => {};
	export let onHandleUsernameClick: (event: MouseEvent, message: Message, resolvedUser?: User) => void;
	export let onHandleUsernameContextMenu: (event: MouseEvent, message: Message, resolvedUser?: User) => void = () => {};
	export let onHandleAlbumAnnouncementKeydown: (event: KeyboardEvent, meta: any, hasFiles: boolean, message?: Message) => void;

	export let LinkPreviewComponent: any;
	export let ensureLinkPreviewLoaded: () => void;

	const fallbackRoleLabels: Record<string, string> = {
		owner: $_('msg_item.role_owner'),
		admin: $_('msg_item.role_admin'),
		mod: $_('msg_item.role_mod'),
		member: $_('msg_item.role_member'),
		guest: $_('msg_item.role_guest')
	};


	let pollEditOpened = '';
	$: if (editingMessageId === message.id && pollAlone(message.text) && pollEditOpened !== message.id) {
		pollEditOpened = message.id;
		const poll = pollIn(message.text);
		const locked = Object.entries(message.reactions ?? {}).some(([id, people]) => people.length > 0 && isPollVote(id));
		queueMicrotask(() => {
			void openPollMaker({ channelId: currentChannel, poll, messageId: message.id, locked });
			onCancelEdit();
		});
	}
	$: if (editingMessageId !== message.id) pollEditOpened = '';
	$: writtenByAi = $isAiAuthor(message, author);
	$: if (writtenByAi) wantAiAuthor(currentChannel, message.userId);
	$: aiWhose = writtenByAi ? whoseAi($_, accountOf($roomAiListOf(currentChannel), message.userId)) : null;
	$: forwardBlocked = serverReadableActionBlock(
		'forward',
		message,
		roomContentKeepReason(currentChannel, channels.find((channel) => channel.id === currentChannel)?.type ?? null, $e2eeStatusRevision)
	);
	$: roleLabelMap = (() => {
		const labels: Record<string, string> = { ...fallbackRoleLabels };
		for (const role of roleDefinitions) {
			labels[role.roleName] = role.displayName;
		}
		return labels;
	})();

	/** The clock, in the reader's locale: the time gutter, and the phone row's header in Compact mode. */
	function formatGutterTime(timestamp: number, locale: string | null | undefined): string {
		const date = new Date(timestamp);
		if (!Number.isFinite(date.getTime())) return '';
		try {
			return date.toLocaleTimeString(locale || undefined, { hour: 'numeric', minute: '2-digit' });
		} catch {
			return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
		}
	}

	// The header stamp follows Settings › Chat › CompleteTimestamps. Compact uses the gutter's
	// formatter, so the clock reads the same at every width; Complete and Detailed add the date
	// in the reader's locale. Reassigned when the mode or locale changes, so the header re-renders.
	$: formatTime = (timestamp: number): string => {
		const mode = displayEnhancementSettingsStore?.timestampDisplayMode;
		if (!mode || mode === 'compact') return formatGutterTime(timestamp, $currentLocale);
		try {
			return formatTimestampForDisplay(timestamp, mode, $currentLocale || undefined);
		} catch {
			return formatTimestampForDisplay(timestamp, mode);
		}
	};

	function formatTimeTooltip(timestamp: number): string {
		return new Date(timestamp).toLocaleString($currentLocale || undefined);
	}

	function getUserColor(user: User | undefined, username: string): string {
		return resolveUserDisplayColor(user?.roleColor, user?.color);
	}

	function getUserTopRoleName(user: User | undefined): string {
		if (!user) return 'guest';
		if (user.highestRole) return user.highestRole;
		return user.dbUserId ? 'member' : 'guest';
	}

	function getRoleBadgeTone(roleName: string): 'owner' | 'admin' | 'mod' | 'default' {
		if (roleName === 'owner') return 'owner';
		if (roleName === 'admin') return 'admin';
		if (roleName === 'mod') return 'mod';
		return 'default';
	}

	function getTopRoleBadgeLabel(user: User | undefined): string | null {
		if (!user || !displayEnhancementSettingsStore.topRoleEverywhereEnabled) return null;
		const roleName = getUserTopRoleName(user);
		return roleLabelMap[roleName] || roleName;
	}

	function getTopRoleBadgeTone(user: User | undefined): 'owner' | 'admin' | 'mod' | 'default' {
		return getRoleBadgeTone(getUserTopRoleName(user));
	}

	function shouldShowStaffTag(user: User | undefined): boolean {
		if (!user || !displayEnhancementSettingsStore.staffTagEnabled) return false;
		const roleName = getUserTopRoleName(user);
		return roleName === 'owner' || roleName === 'admin' || roleName === 'mod';
	}

</script>

{#if !filteredMessage.hidden && isRenderableMessage(message)}
	<!-- svelte-ignore a11y-no-static-element-interactions -->
	<div
		id={messageDomId || `message-${message.id}`}
		data-message-id={message.id}
		class="message {message.isPinned ? 'pinned' : ''} {isPersonalPinned ? 'personal-pinned' : ''} {highlightedMessageId === message.id ? 'highlighted' : ''} {groupedWithPrevious ? 'continuation' : ''} {groupedWithNext ? 'has-continuation' : ''} {ownMessage ? 'own-message' : ''} {deletionModeEnabled ? 'deletion-mode-active' : ''} {message.deliveryState === 'sending' ? 'is-sending' : ''} {message.deliveryState === 'failed' ? 'is-send-failed' : ''}"
		title={ownMessage && message.deliveryState === 'failed' ? (message.deliveryError || $_('msg_item.delivery_unconfirmed')) : undefined}
		on:contextmenu={(e) => onContextMenu(e, message)}
		use:longpress={{ onLongPress: (e) => onLongPress(e, message) }}
		transition:messageItemTransition={{
			...messageAnimation,
			animate: shouldAnimateMessage
		}}
	>
		{#if deletionModeEnabled && canDeleteInDeletionMode && editingMessageId !== message.id}
			<button
				type="button"
				class="deletion-mode-delete-btn w-btn w-btn--danger w-btn--sm"
				disabled={deletionModeDeleting}
				title={$_('msg_item.delete_message')}
				aria-label={$_('msg_item.delete_message')}
				on:click|preventDefault|stopPropagation={() => onDeletionModeDelete(message)}
			>
				<Icon name="trash" size={14} />
				<span>{deletionModeDeleting ? $_('msg_item.deleting') : $_('msg_item.delete')}</span>
			</button>
		{/if}
		<!-- While somebody changes the message they would lie over its text, on a phone all the time. -->
		{#if !notOnServer && editingMessageId !== message.id}
		<MessageItemActions
			{message}
			{ownMessage}
			{quickReactionEmojis}
			{canReact}
			{canPin}
			{canEdit}
			{canRespond}
			{mobileActionsMessageId}
			{displayEnhancementSettingsStore}
			{onReply}
			{onQuickMention}
			{onForward}
			{forwardBlocked}
			{onContextMenu}
			{onOpenReactionPicker}
			{onQuickReact}
			{onHandleUtilityPinToggle}
			{onHandleUtilityEdit}
		/>
		{/if}

	<!-- Time gutter + retention wick (laid out by styles/stream.css; the phone row shows the time in the header) -->
	<time class="msg-time" datetime={new Date(message.timestamp).toISOString()} title={formatTimeTooltip(message.timestamp)}>{formatGutterTime(message.timestamp, $currentLocale)}</time>
	{#if retentionLife !== null}
		<span class="msg-wick" class:soon={retentionLife < 0.15} style="--life: {retentionLife.toFixed(3)}" aria-hidden="true"></span>
	{/if}
	{#if message.isPinned || isPersonalPinned}
		<span class="msg-pin" title={message.isPinned ? $_('messages.pinned_title') : $_('messages.pinned_on_device')}>
			<Icon name="pin" size={12} label={message.isPinned ? $_('messages.pinned_title') : $_('messages.pinned_on_device')} />
		</span>
	{/if}

	<!-- Avatar stamp: identity disc + initial; a profile picture replaces it -->
	{#if groupedWithPrevious}
		<div class="message-avatar message-avatar-spacer" aria-hidden="true"></div>
	{:else}
			<!-- svelte-ignore a11y-click-events-have-key-events -->
			<!-- svelte-ignore a11y-no-static-element-interactions -->
			<div
				class="message-avatar"
				role="button"
				tabindex="0"
				aria-label={displayUsername}
				on:click={(e) => onHandleUsernameClick(e, message, author)}
				on:contextmenu={(e) => onHandleUsernameContextMenu(e, message, author)}
				on:keydown={(e) => {
					if (e.key === 'Enter' || e.key === ' ') {
						e.preventDefault();
						onHandleUsernameClick(e as unknown as MouseEvent, message, author);
					}
				}}
			>
				{#if author?.profilePicture}
					<ProfileMedia src={mediaUrl(author.profilePicture)} alt={displayUsername} class="avatar" />
				{:else}
					<div class="avatar-placeholder" style={$inkFor(getUserColor(author, displayUsername))} aria-hidden="true">
						{Array.from(displayUsername.trim())[0]?.toUpperCase() ?? '?'}
					</div>
				{/if}
				{#if author?.overlayUrl && $profileDecorationsVisible}
					<ProfileDecoration user={author} class="avatar-overlay-badge" />
				{/if}
			</div>
	{/if}
	<!-- Message Content -->
	<div class="message-body">
		<MessageHeader
			{author}
			{displayUsername}
			{message}
			{deletionLabel}
			isBot={writtenByAi}
			{aiWhose}
			{isPersonalPinned}
			{groupedWithPrevious}
			{displayEnhancementSettingsStore}
			onUsernameClick={onHandleUsernameClick}
			onUsernameContextMenu={onHandleUsernameContextMenu}
			{getUserColor}
			{getTopRoleBadgeLabel}
			{getTopRoleBadgeTone}
			{shouldShowStaffTag}
			{formatTime}
			{formatTimeTooltip}
		/>
		<!-- Reply Preview -->
		{#if replyToMsg}
			<MessageReplyPreview {replyToMsg} {onJumpToMessage} channelId={currentChannel} />
		{:else if quoteCanLoad && message.replyTo}
			<!-- The quoted message is not among the rows held here; pressing it loads it. -->
			<MessageReplyPreview quotedId={message.replyTo} {onJumpToMessage} />
		{/if}

		<!-- Message Content or Edit Mode -->
		{#if editingMessageId === message.id && !pollAlone(message.text)}
			<MessageEditForm
				messageId={message.id}
				{editText}
				onSave={(text) => onSaveEdit(message.id, text)}
				onCancel={onCancelEdit}
			/>
		{:else}
			<MessageContent
				{message}
				{messageText}
				filtered={filteredMessage.pieces}
				{albumAnnouncementUploadName}
				{translatedText}
				{translationLoading}
				{translationSourceLang}
				{translationError}
				{gifCaptionStyleClass}
				{displayEnhancementSettingsStore}
				{currentChannel}
				{channels}
				{onOpenMapPanel}
				{onOpenFullMapTab}
				{onOpenPreferredMapSurface}
				{onOpenDirectionsExternal}
				{onHandleAlbumActivate}
				{onTriggerAlbumUpload}
				{onOpenAlbumPanel}
				{onOpenAlbumPreview}
				{onEnlargeImage}
				{onEnlargeVideo}
				{onImageContextMenu}
				{onDownloadAttachment}
					{onHandleMarkdownContentClick}
					{LinkPreviewComponent}
					{ensureLinkPreviewLoaded}
					{onHandleAlbumAnnouncementKeydown}
				/>
			{#if message.isEdited}
				<span class="edited-mark" title={$_('messages.edited_title')}>({$_('messages.edited')})</span>
			{/if}
		{/if}

		<MessageDeliveryRow
			{ownMessage}
			deliveryState={message.deliveryState}
			deliveryOutcome={message.deliveryOutcome}
			deliveryError={message.deliveryError}
			acts={notOnServer ? unsentActs(currentChannel, message, takeBack) : null}
		/>
		{#if refusedEdit && editingMessageId !== message.id}
			<MessageDeliveryRow
				{ownMessage}
				deliveryState="failed"
				deliveryOutcome="rejected"
				deliveryError={$_('delivery.edit_not_saved', { values: { reason: refusedEdit.reason } })}
				words={refusedEdit.words}
				acts={refusedEditActs(refusedEdit, canEdit ? (words) => onEditAgain(message, words) : undefined)}
			/>
		{/if}
		{#if ownMessage && !message.deliveryState && message.persistenceState}
			<MessagePersistenceRow
				persistenceState={message.persistenceState}
				persistenceError={message.persistenceError}
			/>
		{/if}
		<MessageReactions {message} {currentUser} {emojis} canReact={canReact && !notOnServer} {onToggleReaction} />
	</div>
</div>
{/if}

<style>
	/* Row layout, states and the stamp live in styles/stream.css; this block holds only the
	   deletion-mode affordance, which exists only on this component. */
	:global(.messages-pane .message.deletion-mode-active) {
		cursor: crosshair;
	}

	:global(.messages-pane .message.deletion-mode-active:hover::before) {
		background: color-mix(in srgb, var(--w-danger) 8%, transparent);
		box-shadow: inset 0 0 0 var(--w-bw) color-mix(in srgb, var(--w-danger) 35%, transparent);
	}

	/* Kit danger button (w-btn--danger), parked on the row's right edge until the row is hovered. */
	.deletion-mode-delete-btn {
		position: absolute;
		right: 0;
		top: 50%;
		z-index: 4;
		transform: translateY(-50%);
		opacity: 0;
		pointer-events: none;
		transition:
			opacity var(--w-dur-1) var(--w-ease),
			background-color var(--w-dur-1) var(--w-ease),
			color var(--w-dur-1) var(--w-ease);
	}

	/* an opaque face over the text it sits on; the kit's hover fill takes over */
	.deletion-mode-delete-btn:not(:hover) {
		background: var(--w-bg);
	}

	:global(.message.deletion-mode-active:hover) .deletion-mode-delete-btn,
	.deletion-mode-delete-btn:focus-visible {
		opacity: 1;
		pointer-events: auto;
	}

	.deletion-mode-delete-btn:disabled {
		opacity: 0.8;
		cursor: progress;
	}
</style>
