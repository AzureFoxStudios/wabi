import { describe, expect, test } from 'bun:test';
import { buildMessageMenu, type MessageMenuInput } from './messageContextMenuItems';

const words: Record<string, string> = {
	'context_menu.reply': 'Reply',
	'context_menu.add_reaction': 'Add reaction',
	'context_menu.quick_mention': 'Quick mention',
	'context_menu.translate': 'Translate',
	'context_menu.forward': 'Forward',
	'context_menu.copy_text': 'Copy text',
	'context_menu.copy_quote': 'Copy quote',
	'context_menu.copy_message_link': 'Copy message link',
	'context_menu.download': 'Download',
	'context_menu.add_to_album': 'Add to album',
	'context_menu.edit_message': 'Edit message',
	'context_menu.pin_message': 'Pin message',
	'context_menu.unpin_message': 'Unpin message',
	'context_menu.pin_local_message': 'Pin on this device',
	'context_menu.unpin_local_message': 'Unpin on this device',
	'context_menu.delete_message': 'Delete message',
	'context_menu.delete_message_uploads': 'Delete message and uploads…',
	'context_menu.delete_message_uploads_hint': 'Its files stop opening too',
	'context_menu.delete_message_unavailable_hint': 'Only your own messages can be deleted',
	'report.title': 'Report message',
	'lpm.title': 'Promote to Lore'
};
const noop = () => {};

function input(patch: Partial<MessageMenuInput> = {}): MessageMenuInput {
	return {
		t: (key) => words[key] ?? key,
		isOwn: false,
		canEdit: false,
		canDelete: true,
		hasFile: false,
		canCopyText: true,
		isPinned: false,
		isPersonalPinned: false,
		translatorEnabled: true,
		quickMentionEnabled: true,
		personalPinsEnabled: true,
		onReply: noop,
		onAddReaction: noop,
		onQuickMention: noop,
		onTranslate: noop,
		onForward: noop,
		onCopyText: noop,
		onCopyQuote: noop,
		onCopyMessageLink: noop,
		onDownload: noop,
		onAddToAlbum: noop,
		onPromoteToLore: noop,
		onEdit: noop,
		onPin: noop,
		onTogglePersonalPin: noop,
		onReport: noop,
		onDelete: noop,
		...patch
	};
}

/** Row ids per hairline group, the shape the menu draws. */
function groups(entries: ReturnType<typeof buildMessageMenu>): string[][] {
	const out: string[][] = [[]];
	for (const entry of entries) {
		if (entry.type === 'separator') out.push([]);
		else out[out.length - 1].push(entry.id);
	}
	return out;
}

describe('message menu (§8.9)', () => {
	test('where a member cannot write, Reply, Quick mention and Edit go; React and Delete stay', () => {
		const ids = buildMessageMenu(input({ canRespond: false, canEdit: false, canDelete: true, isOwn: true })).map((entry) => entry.id);
		for (const gone of ['reply', 'quick-mention', 'edit']) expect(ids).not.toContain(gone);
		for (const kept of ['react', 'copy', 'delete']) expect(ids).toContain(kept);
		expect(buildMessageMenu(input({ canRespond: false })).map((entry) => entry.id)).not.toContain('quick-mention');
	});

	test('groups read respond · share · edit · moderate, with delete last', () => {
		const menu = buildMessageMenu(input({ canEdit: true }));
		expect(groups(menu)).toEqual([
			['reply', 'react', 'quick-mention', 'translate'],
			['forward', 'copy', 'copy-quote', 'copy-link'],
			['edit', 'pin', 'personal-pin'],
			['report', 'delete']
		]);
		expect(menu.at(-1)?.id).toBe('delete');
		expect(menu.at(-1)?.danger).toBe(true);
	});

	test('every row has its own glyph and moderation wears the seal', () => {
		const menu = buildMessageMenu(input({ canEdit: true, hasFile: true }));
		const icons = menu.filter((entry) => entry.type !== 'separator').map((entry) => entry.icon);
		expect(new Set(icons).size).toBe(icons.length);
		const byId = Object.fromEntries(menu.map((entry) => [entry.id, entry]));
		expect(byId.report.seal).toBe(true);
	});

	test('delete names the uploads and carries the hint only when files are attached', () => {
		const plain = buildMessageMenu(input()).at(-1)!;
		expect(plain.label).toBe('Delete message');
		expect(plain.hint).toBeUndefined();
		const withFiles = buildMessageMenu(input({ hasFile: true })).at(-1)!;
		expect(withFiles.label).toBe('Delete message and uploads…');
		expect(withFiles.hint).toBe('Its files stop opening too');
		const unavailable = buildMessageMenu(input({ canDelete: false, hasFile: true })).at(-1)!;
		expect(unavailable.label).toBe('Delete message');
		expect(unavailable.disabled).toBe(true);
		expect(unavailable.onSelect).toBeUndefined();
	});

	test('every row takes its words from the language files', () => {
		const menu = buildMessageMenu(input({ hasFile: true, canEdit: true, t: (key) => `<${key}>` }));
		expect(menu.filter((entry) => entry.type !== 'separator' && !entry.label?.includes('<')).map((entry) => entry.label)).toEqual([]);
	});

	test('a message this device has not opened yet offers nothing that needs its words', () => {
		const ids = (patch: Partial<MessageMenuInput>) => buildMessageMenu(input({ canEdit: true, onShareOut: noop, ...patch })).filter((entry) => !entry.disabled).map((entry) => entry.id);
		const words = ['reply', 'translate', 'copy', 'copy-quote', 'share-out', 'edit'];
		expect(ids({})).toEqual(expect.arrayContaining(words));
		for (const id of words) expect(ids({ sealed: true, canCopyText: false })).not.toContain(id);
		for (const id of ['react', 'copy-link', 'pin', 'delete']) expect(ids({ sealed: true, canCopyText: false })).toContain(id);
	});

	test('own messages drop quick mention and report; file rows need a file', () => {
		const ids = buildMessageMenu(input({ isOwn: true })).map((entry) => entry.id);
		expect(ids).not.toContain('quick-mention');
		expect(ids).not.toContain('report');
		const fileIds = buildMessageMenu(input({ hasFile: true })).map((entry) => entry.id);
		expect(fileIds).toEqual(expect.arrayContaining(['download', 'add-to-album', 'promote-to-lore']));
	});

	test('no empty groups or doubled separators when optional rows are absent', () => {
		const menu = buildMessageMenu(
			input({ onAddReaction: undefined, onQuickMention: undefined, onTranslate: undefined, onForward: undefined, onReport: undefined, personalPinsEnabled: false })
		);
		expect(groups(menu).every((group) => group.length > 0)).toBe(true);
		expect(groups(menu)).toEqual([['reply'], ['copy', 'copy-quote', 'copy-link'], ['pin', 'delete']]);
	});

	test('Pin is left out when this person may not pin the message', () => {
		const ids = buildMessageMenu(input({ onPin: undefined })).map((entry) => entry.id);
		expect(ids).not.toContain('pin');
		expect(ids).toContain('personal-pin');
	});
});

describe('message menu under experimental encryption', () => {
	test('albums and forwarding are off with a reason, Lore is not offered, report and translate stay', () => {
		const menu = buildMessageMenu(input({ hasFile: true, keepReason: 'checking' }));
		const row = (id: string) => menu.find((entry) => entry.id === id);
		expect(row('add-to-album')?.disabled).toBe(true);
		expect(row('add-to-album')?.onSelect).toBeUndefined();
		expect(row('add-to-album')?.hint).toContain('server-readable');
		expect(row('add-to-album')?.hint).toContain('still checking');
		expect(row('add-to-album')?.hint).not.toContain('uses experimental encryption');
		expect(row('forward')?.disabled).toBe(true);
		expect(row('forward')?.onSelect).toBeUndefined();
		expect(row('promote-to-lore')).toBeUndefined();
		expect(row('report')?.onSelect).toBe(noop);
		expect(row('translate')?.onSelect).toBe(noop);
	});

	test('server-readable messages keep every row as before', () => {
		const menu = buildMessageMenu(input({ hasFile: true }));
		expect(menu.find((entry) => entry.id === 'add-to-album')?.disabled).toBeFalsy();
		expect(menu.find((entry) => entry.id === 'forward')?.disabled).toBeFalsy();
		expect(menu.find((entry) => entry.id === 'promote-to-lore')).toBeDefined();
	});
});
