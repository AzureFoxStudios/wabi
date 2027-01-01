<script lang="ts">
	import type { KeepReason } from '$lib/privacy/contentEgress';
	import { _ } from '$lib/i18n';
	import type { Message, User } from '$lib/socket';
	import ReactionPickerPopover from './ReactionPickerPopover.svelte';
	import MessageContextMenu from '../MessageContextMenu.svelte';
	import ReportMessageDialog from '../ReportMessageDialog.svelte';
	import { offeredRemoval, type AiRemoval } from '$lib/aiRoomRemoval';
	import { askAndRemoveAi } from '$lib/aiRoomRemovalPrompt';
	import { roomAiListOf } from '$lib/roomAiPlace';
	import { hasShareSheet, shareMessage } from '$lib/share/shareOut';
	import ForwardDialog from '../ForwardDialog.svelte';
	import ConfirmDialog from '../ConfirmDialog.svelte';
	import ImageLightbox from '../ImageLightbox.svelte';
	import VideoLightbox from '../VideoLightbox.svelte';

	export let UserPopoutComponent: any = null;
	export let EmojiPickerComponent: any = null;
	export let BlendImportSettingsModalComponent: any = null;

	export let showUserPopout = false;
	export let popoutUser: User | null = null;
	export let popoutAnchorElement: HTMLElement | null = null;
	export let popoutIsOwnProfile = false;
	export let showReactionPicker = false;
	export let reactionPickerX = 0;
	export let reactionPickerY = 0;
	export let contextMenuMessage: Message | null = null;
	/** Why the menu's message keeps its content on the device (privacy/contentEgress.ts), or null. */
	export let contextMenuKeepReason: KeepReason | null = null;
	/** The room the message list shows; reports name it rather than the app's current channel. */
	export let reportChannelId = '';
	export let contextMenuVisible = false;
	export let contextMenuX = 0;
	export let contextMenuY = 0;
	export let showForwardDialog = false;
	export let forwardMessage: Message | null = null;
	export let showDeleteConfirm = false;
	export let messageToDelete: Message | null = null;
	export let showBlendImportSettings = false;
	export let blendImportSourcePath = '';
	export let blendImportFileName = '';
	export let blendImportSubmitting = false;
	export let enlargedImage: string | null = null;
	export let enlargedVideo: string | null = null;
	export let currentImageGallery: string[] = [];
	export let sharedFileName: (url: string) => string | null | undefined = () => null;
	export let sharedSmallCopy: (url: string) => string | null = () => null;
	export let sharedFileSize: (url: string) => number | null = () => null;
	export let quickMentionEnabled = false;
	export let personalPinsEnabled = false;

	export let isOwnMessage: (message: Message) => boolean;
	export let canDeleteMessage: (message: Message) => boolean = (message) => isOwnMessage(message);
	/** False where this person cannot write: no Edit, Reply, Quick mention or Add to album. */
	export let canEdit = true;
	export let canRespond = true;
	export let isPersonalPinnedMessage: (messageId: string) => boolean;
	export let getDeleteConfirmMessage: (message: Message | null) => string;
	export let handleOpenFullProfile: (event: CustomEvent<any>) => void;
	export let handleReactionSelect: (event: CustomEvent<any>) => void;
	export let closeReactionPicker: () => void;
	export let handleEdit: () => void;
	export let handleDelete: () => void;
	/** Absent when this person may not pin the menu's message. */
	export let handlePin: (() => void) | undefined = undefined;
	export let handleReply: (message?: Message) => void;
	export let handleQuickMention: (message?: Message) => void;
	export let handleTogglePersonalPin: (message?: Message) => void;
	export let handleDownload: () => void;
	export let handleAddToAlbum: (() => void) | undefined = undefined;
	export let handleAddToGallery: () => void;
	export let albumsAgreed = false;
	export let handlePromoteToLore: (() => void) | undefined = undefined;
	export let handleRoleReactions: (() => void) | undefined = undefined;
	export let handleCopyQuote: () => void;
	export let handleCopyMessageLink: () => void;
	export let handleForward: () => void;
	/** Absent for a guest, who cannot react. */
	export let handleAddReaction: (() => void) | undefined = undefined;
	export let handleTranslate: () => void;
	export let confirmDeleteMessage: () => void;
	export let queueBlendImport: (event: CustomEvent<any>) => void | Promise<void>;
	export let closeEnlargedImage: () => void;
	export let closeEnlargedVideo: () => void;

	let showReportDialog = false;
	let reportMessage: Message | null = null;
	function handleReport() {
		if (!contextMenuMessage || isOwnMessage(contextMenuMessage)) return;
		reportMessage = contextMenuMessage;
		contextMenuVisible = false;
		showReportDialog = true;
	}
	$: aiRemoval = offeredRemoval($roomAiListOf(reportChannelId), contextMenuMessage);
	function handleRemoveAi(removal: AiRemoval) {
		contextMenuVisible = false;
		void askAndRemoveAi(removal, reportChannelId);
	}
	function handleShareOut() {
		const message = contextMenuMessage;
		contextMenuVisible = false;
		if (message) void shareMessage(message, reportChannelId);
	}
	function closeReport() {
		showReportDialog = false;
		reportMessage = null;
	}
</script>

{#if UserPopoutComponent}
	<svelte:component
		this={UserPopoutComponent}
		bind:isOpen={showUserPopout}
		bind:user={popoutUser}
		anchorElement={popoutAnchorElement}
		isOwnProfile={popoutIsOwnProfile}
		on:close={() => {
			showUserPopout = false;
			popoutUser = null;
			popoutAnchorElement = null;
			popoutIsOwnProfile = false;
		}}
		on:openFullProfile={handleOpenFullProfile}
	/>
{/if}

{#if showReactionPicker}
	<ReactionPickerPopover
		{EmojiPickerComponent}
		x={reactionPickerX}
		y={reactionPickerY}
		onSelect={handleReactionSelect}
		onClose={closeReactionPicker}
	/>
{/if}

{#if contextMenuMessage}
	<MessageContextMenu
		message={contextMenuMessage}
		canManageOwnMessage={isOwnMessage(contextMenuMessage) && canEdit}
		canDeleteMessage={canDeleteMessage(contextMenuMessage)}
		{canRespond}
		bind:visible={contextMenuVisible}
		x={contextMenuX}
		y={contextMenuY}
		onEdit={handleEdit}
		onDelete={handleDelete}
		onPin={handlePin}
		onReply={handleReply}
		onQuickMention={handleQuickMention}
		onTogglePersonalPin={handleTogglePersonalPin}
		onDownload={handleDownload}
		onAddToAlbum={handleAddToAlbum}
		onAddToGallery={handleAddToGallery}
		{albumsAgreed}
		onPromoteToLore={handlePromoteToLore}
		onRoleReactions={handleRoleReactions}
		onCopyQuote={handleCopyQuote}
		onCopyMessageLink={handleCopyMessageLink}
		onForward={handleForward}
		onShareOut={hasShareSheet() ? handleShareOut : undefined}
		onAddReaction={handleAddReaction}
		onTranslate={handleTranslate}
		onReport={handleReport}
		onRemoveAi={aiRemoval ? () => aiRemoval && handleRemoveAi(aiRemoval) : undefined}
		roomKeepReason={contextMenuKeepReason}
		quickMentionEnabled={quickMentionEnabled}
		personalPinsEnabled={personalPinsEnabled}
		isPersonalPinned={isPersonalPinnedMessage(contextMenuMessage.id)}
	/>
{/if}

<ReportMessageDialog visible={showReportDialog} message={reportMessage} channelId={reportChannelId} onClose={closeReport} />
<ForwardDialog bind:visible={showForwardDialog} bind:message={forwardMessage} roomId={reportChannelId} />

<ConfirmDialog
	isOpen={showDeleteConfirm}
	title={$_('messages.confirm.delete_title')}
	message={getDeleteConfirmMessage(messageToDelete)}
	confirmText={$_('messages.confirm.delete_confirm')}
	variant="danger"
	onConfirm={confirmDeleteMessage}
	onCancel={() => showDeleteConfirm = false}
/>

{#if BlendImportSettingsModalComponent}
	<svelte:component
		this={BlendImportSettingsModalComponent}
		isOpen={showBlendImportSettings}
		sourcePath={blendImportSourcePath}
		fileName={blendImportFileName}
		isSubmitting={blendImportSubmitting}
		on:close={() => {
			if (!blendImportSubmitting) showBlendImportSettings = false;
		}}
		on:submit={queueBlendImport}
	/>
{/if}

<ImageLightbox imageUrl={enlargedImage} gallery={currentImageGallery} nameOf={sharedFileName} smallOf={sharedSmallCopy} weightOf={sharedFileSize} onClose={closeEnlargedImage} />
<VideoLightbox videoUrl={enlargedVideo} nameOf={sharedFileName} onClose={closeEnlargedVideo} />
