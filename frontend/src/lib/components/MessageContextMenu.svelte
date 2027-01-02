<script lang="ts">
	import type { Message } from '$lib/socket';
	import { currentUser } from '$lib/socket';
	import { get } from 'svelte/store';
	import ContextMenu from '$lib/components/context-menu/ContextMenu.svelte';
	import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import { getTranslatorSettings } from '$lib/components/message/messageTranslator';
	import { buildMessageMenu } from './messageContextMenuItems';
	import { keepReasonFor, type KeepReason } from '$lib/privacy/contentEgress';
	import { privateMediaToGallery } from '$lib/privacy/privateMediaToGallery';
	import { galleryAttachmentItems } from '$lib/galleryFromMessage';
	import { getMessageAttachmentActionItems } from './message/messageAttachmentActions';
	import { isE2eeEnvelopeText } from '$lib/e2eeEnvelope';
	import { _ } from '$lib/i18n';

	export let message: Message;
	export let x = 0;
	export let y = 0;
	export let visible = false;
	export let onEdit: () => void;
	export let onDelete: () => void;
	export let onPin: (() => void) | undefined = undefined;
	export let onReply: () => void;
	export let onDownload: (() => void) | undefined = undefined;
	export let onAddToAlbum: (() => void) | undefined = undefined;
	export let onAddToGallery: (() => void) | undefined = undefined;
	/** Every member of this conversation agreed to server-readable albums. */
	export let albumsAgreed = false;
	export let onPromoteToLore: (() => void) | undefined = undefined;
	export let onRoleReactions: (() => void) | undefined = undefined;
	export let onCopyText: () => void;
	export let onCopyMessageLink: (() => void) | undefined = undefined;
	export let onCopyQuote: (() => void) | undefined = undefined;
	export let onForward: (() => void) | undefined = undefined;
	export let onShareOut: (() => void) | undefined = undefined;
	export let onAddReaction: (() => void) | undefined = undefined;
	export let onTranslate: (() => void) | undefined = undefined;
	export let onQuickMention: (() => void) | undefined = undefined;
	export let onTogglePersonalPin: (() => void) | undefined = undefined;
	export let onReport: (() => void) | undefined = undefined;
	export let onRemoveAi: (() => void) | undefined = undefined;
	export let quickMentionEnabled = true;
	export let personalPinsEnabled = true;
	export let isPersonalPinned = false;
	/** The room's (or caller's) reason to keep content on the device; the message's own flag is added here. */
	export let roomKeepReason: KeepReason | null = null;
	export let canManageOwnMessage: boolean | null = null;
	export let canDeleteMessage: boolean | null = null;
	export let canRespond = true;

	function getCurrentIdentityIds(): string[] {
		if (!$currentUser) return [];
		const ids: string[] = [];
		if ($currentUser.id) ids.push($currentUser.id);
		if ($currentUser.dbUserId) ids.push(`user-${$currentUser.dbUserId}`, String($currentUser.dbUserId));
		return ids;
	}

	$: isOwnMessageByIdentity = (() => {
		if (!$currentUser) return false;
		return getCurrentIdentityIds().includes(message.userId);
	})();
	$: canEditMessage = canManageOwnMessage ?? isOwnMessageByIdentity;
	$: canDeleteResolved = canDeleteMessage ?? canEditMessage;
	$: hasGalleryMedia = galleryAttachmentItems(getMessageAttachmentActionItems(message)).length > 0;
	$: hasFile = message.type === 'file' && (Boolean(message.fileUrl) || (message.files?.length ?? 0) > 0);
	$: sealed = isE2eeEnvelopeText(message.text);
	$: canCopyText = !sealed && !!message.text?.trim();

	function closeMenu() { visible = false; }

	// `visible` is intentionally an explicit dependency. Translator settings live
	// in localStorage, so reopening the menu must rebuild actions after an Add-ons
	// settings change without requiring a page reload.
	$: items = buildItems(visible, message, roomKeepReason, hasGalleryMedia, $privateMediaToGallery, albumsAgreed, onRemoveAi, isOwnMessageByIdentity, canEditMessage, canDeleteResolved, canRespond, hasFile, canCopyText, sealed, isPersonalPinned, quickMentionEnabled, personalPinsEnabled, onReply, onAddReaction, onQuickMention, onTranslate, onForward, onShareOut, onCopyText, onCopyQuote, onCopyMessageLink, onDownload, onAddToAlbum, onAddToGallery, onPromoteToLore, onRoleReactions, onEdit, onPin, onTogglePersonalPin, onReport, onDelete);

	function buildItems(_menuVisible: boolean, _message: Message, _room: KeepReason | null, galleryMedia: boolean, galleryAllowed: boolean, albumsOpen: boolean, removeAi: (() => void) | undefined, isOwn = isOwnMessageByIdentity, canEdit = canEditMessage, canDelete = canDeleteResolved, respond = canRespond, file = hasFile, copyText = canCopyText, isSealed = sealed, personalPinned = isPersonalPinned, quickMention = quickMentionEnabled, personalPins = personalPinsEnabled, reply = onReply, addReaction = onAddReaction, quickMentionFn = onQuickMention, translate = onTranslate, forward = onForward, shareOut = onShareOut, copy = onCopyText, copyQuote = onCopyQuote, copyLink = onCopyMessageLink, download = onDownload, addToAlbum = onAddToAlbum, addToGallery = onAddToGallery, promote = onPromoteToLore, roleReactions = onRoleReactions, edit = onEdit, pin = onPin, togglePersonalPin = onTogglePersonalPin, report = onReport, remove = onDelete): MenuEntry[] {
		return buildMessageMenu({
			t: get(_),
			isOwn,
			canEdit,
			canDelete,
			canRespond: respond,
			hasFile: file,
			canCopyText: copyText,
			sealed: isSealed,
			isPinned: !!message.isPinned,
			isPersonalPinned: personalPinned,
			keepReason: keepReasonFor(message, roomKeepReason),
			translatorEnabled: getTranslatorSettings().mode !== 'off',
			quickMentionEnabled: quickMention,
			personalPinsEnabled: personalPins,
			onReply: reply,
			onAddReaction: addReaction,
			onQuickMention: quickMentionFn,
			onTranslate: translate,
			onForward: forward,
			onShareOut: shareOut,
			onCopyText: copy,
			onCopyQuote: copyQuote,
			onCopyMessageLink: copyLink,
			onDownload: download,
			onAddToAlbum: addToAlbum,
			albumsAgreed: albumsOpen,
			onAddToGallery: galleryMedia ? addToGallery : undefined,
			privateMediaToGallery: galleryAllowed,
			onPromoteToLore: promote,
			onRoleReactions: roleReactions,
			onEdit: edit,
			onPin: pin,
			onTogglePersonalPin: togglePersonalPin,
			onReport: report,
			onRemoveAi: removeAi,
			onDelete: remove
		});
	}
</script>

<ContextMenu open={visible} {x} {y} {items} ariaLabel={$_('context_menu.aria_label')} on:close={closeMenu} />
