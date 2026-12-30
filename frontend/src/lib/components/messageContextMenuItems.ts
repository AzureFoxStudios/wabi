/**
 * The message menu's rows (design contract §7.4, §8.9), kept out of MessageContextMenu.svelte so
 * the grouping and the delete wording can be tested without a DOM.
 *
 * One group per kind of action, separated by hairlines: respond · share · edit · moderate (seal
 * glyph) · delete last. Every row has its own registry glyph (reply, quote, link, flag, globe and
 * smilePlus are distinct meanings, §6). The delete row names the uploads, with its hint, only when
 * the message actually has files attached.
 */
import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
import { albumsHint, forwardHint, galleryHint, type KeepReason } from '$lib/privacy/contentEgress';

type Action = (() => void) | undefined;

export interface MessageMenuInput {
	/** The locale formatter (`get(_)`). */
	t: (key: string) => string;
	isOwn: boolean;
	canEdit: boolean;
	canDelete: boolean;
	/** False where this person cannot write (an Announcement channel): no Reply, no Quick mention. */
	canRespond?: boolean;
	hasFile: boolean;
	canCopyText: boolean;
	/** This device has not opened the message yet: there are no words to answer, share, quote or edit. */
	sealed?: boolean;
	isPinned: boolean;
	isPersonalPinned: boolean;
	/**
	 * The message or its room is under experimental encryption: rows that would hand its content to
	 * a server-readable feature (albums, Lore, forwarding as a new message) are off, with a reason.
	 */
	keepReason?: KeepReason | null;
	translatorEnabled: boolean;
	quickMentionEnabled: boolean;
	personalPinsEnabled: boolean;
	onReply: Action;
	onAddReaction?: Action;
	onQuickMention?: Action;
	onTranslate?: Action;
	onForward?: Action;
	/** Present only where there is a share sheet (share/shareOut.ts). */
	onShareOut?: Action;
	onCopyText: Action;
	onCopyQuote?: Action;
	onCopyMessageLink?: Action;
	onDownload?: Action;
	onAddToAlbum?: Action;
	/** Every member of the conversation agreed to server-readable albums. */
	albumsAgreed?: boolean;
	/** Present only when the message has media a gallery can show. */
	onAddToGallery?: Action;
	/** The person allowed gallery copies from kept content (privacy/privateMediaToGallery.ts). */
	privateMediaToGallery?: boolean;
	onPromoteToLore?: Action;
	/** Staff only, on a message in a shared room: link emoji on it to roles. */
	onRoleReactions?: Action;
	onEdit: Action;
	/** Absent when the server would refuse this person's pin (messagePermissions.ts). */
	onPin?: Action;
	onTogglePersonalPin?: Action;
	onReport?: Action;
	/** Present only while the server would let this person take this AI out of the room (aiRoomRemoval.ts). */
	onRemoveAi?: Action;
	onDelete: Action;
}

export function buildMessageMenu(input: MessageMenuInput): MenuEntry[] {
	const { t, sealed } = input;

	const canRespond = input.canRespond ?? true;
	const respond: MenuEntry[] = canRespond ? [{ id: 'reply', label: t('context_menu.reply'), icon: 'reply', disabled: sealed, hint: sealed ? t('messages.opening_encrypted') : undefined, onSelect: input.onReply }] : [];
	if (input.onAddReaction) respond.push({ id: 'react', label: t('context_menu.add_reaction'), icon: 'smilePlus', onSelect: input.onAddReaction });
	if (canRespond && input.quickMentionEnabled && input.onQuickMention && !input.isOwn) {
		respond.push({ id: 'quick-mention', label: t('context_menu.quick_mention'), icon: 'at', onSelect: input.onQuickMention });
	}
	if (input.translatorEnabled && input.onTranslate && input.canCopyText) {
		respond.push({ id: 'translate', label: t('context_menu.translate'), icon: 'globe', onSelect: input.onTranslate });
	}

	const share: MenuEntry[] = [];
	const keep = input.keepReason ?? null;
	if (input.onForward) {
		share.push(
			keep
				? { id: 'forward', label: t('context_menu.forward'), icon: 'forward', disabled: true, hint: forwardHint(keep) }
				: { id: 'forward', label: t('context_menu.forward'), icon: 'forward', onSelect: input.onForward }
		);
	}
	if (input.onShareOut && (input.canCopyText || input.hasFile)) share.push({ id: 'share-out', label: t('phone_share.to_another_app'), icon: 'share', onSelect: input.onShareOut });
	share.push({ id: 'copy', label: t('context_menu.copy_text'), icon: 'copy', disabled: !input.canCopyText, onSelect: input.onCopyText });
	if (input.onCopyQuote) share.push({ id: 'copy-quote', label: t('context_menu.copy_quote'), icon: 'quote', disabled: sealed, onSelect: input.onCopyQuote });
	if (input.onCopyMessageLink) share.push({ id: 'copy-link', label: t('context_menu.copy_message_link'), icon: 'link', onSelect: input.onCopyMessageLink });
	if (input.hasFile && input.onDownload) share.push({ id: 'download', label: t('context_menu.download'), icon: 'download', onSelect: input.onDownload });
	if (input.hasFile && input.onAddToAlbum) {
		share.push(
			keep && !input.albumsAgreed
				? { id: 'add-to-album', label: t('context_menu.add_to_album'), icon: 'image', disabled: true, hint: albumsHint(keep) }
				: { id: 'add-to-album', label: t('context_menu.add_to_album'), icon: 'image', onSelect: input.onAddToAlbum }
		);
	}
	if (input.hasFile && input.onAddToGallery) {
		share.push(
			keep && !input.privateMediaToGallery
				? { id: 'add-to-gallery', label: t('context_menu.add_to_gallery'), icon: 'image', disabled: true, hint: galleryHint(keep) }
				: { id: 'add-to-gallery', label: t('context_menu.add_to_gallery'), icon: 'image', onSelect: input.onAddToGallery }
		);
	}
	if (input.hasFile && input.onPromoteToLore && !keep) {
		share.push({ id: 'promote-to-lore', label: `${t('lpm.title')}…`, icon: 'box', keepCase: true, onSelect: input.onPromoteToLore });
	}

	const edit: MenuEntry[] = [];
	if (input.canEdit) edit.push({ id: 'edit', label: t('context_menu.edit_message'), icon: 'pencil', disabled: sealed, onSelect: input.onEdit });
	if (input.onPin) {
		edit.push({
			id: 'pin',
			label: input.isPinned ? t('context_menu.unpin_message') : t('context_menu.pin_message'),
			icon: 'pin',
			onSelect: input.onPin
		});
	}
	if (input.onRoleReactions) {
		edit.push({ id: 'role-reactions', label: t('context_menu.role_reactions'), icon: 'smilePlus', onSelect: input.onRoleReactions });
	}
	if (input.personalPinsEnabled && input.onTogglePersonalPin) {
		edit.push({
			id: 'personal-pin',
			label: input.isPersonalPinned ? t('context_menu.unpin_local_message') : t('context_menu.pin_local_message'),
			icon: 'star',
			onSelect: input.onTogglePersonalPin
		});
	}

	const moderate: MenuEntry[] = [];
	if (input.onReport && !input.isOwn) moderate.push({ id: 'report', label: t('report.title'), icon: 'flag', seal: true, onSelect: input.onReport });
	if (input.onRemoveAi) moderate.push({ id: 'remove-ai', label: t('room_ai.remove'), icon: 'logout', seal: true, onSelect: input.onRemoveAi });

	const list: MenuEntry[] = [];
	[respond, share, edit, moderate].forEach((group, index) => {
		if (!group.length) return;
		if (list.length) list.push({ id: `group-${index}`, type: 'separator' });
		list.push(...group);
	});
	list.push(deleteEntry(input));
	return list;
}

/** "Delete message", or "Delete message and uploads…" with its hint only when files are attached. */
function deleteEntry(input: MessageMenuInput): MenuEntry {
	const { t } = input;
	if (!input.canDelete) {
		return {
			id: 'delete',
			label: t('context_menu.delete_message'),
			hint: t('context_menu.delete_message_unavailable_hint'),
			icon: 'trash',
			danger: true,
			disabled: true
		};
	}
	if (input.hasFile) {
		return {
			id: 'delete',
			label: t('context_menu.delete_message_uploads'),
			hint: t('context_menu.delete_message_uploads_hint'),
			icon: 'trash',
			danger: true,
			onSelect: input.onDelete
		};
	}
	return { id: 'delete', label: t('context_menu.delete_message'), icon: 'trash', danger: true, onSelect: input.onDelete };
}
