import { describe, expect, test } from 'bun:test';
import { offeredRemoval, removeAiFromRoom } from './aiRoomRemoval';
import { parseRoomAiAccounts } from './roomAiAccounts';
import { buildMessageMenu } from './components/messageContextMenuItems';

const list = (canRemove: unknown) => parseRoomAiAccounts({ channelId: 'chat', accounts: [{ id: 7, name: 'robin', kind: 'member_ai', canRemove }] });

describe('taking an AI out of the room', () => {
	test('is offered only on the word of the server, for that AI', () => {
		expect(offeredRemoval(list(true), { userId: 'user-7' })).toEqual({ botUserId: 7, name: 'robin' });
		for (const no of [false, undefined, 'true', 1]) expect(offeredRemoval(list(no), { userId: 'user-7' })).toBeNull();
		expect(offeredRemoval(list(true), { userId: 'user-8' })).toBeNull();
		expect(offeredRemoval(list(true), null)).toBeNull();
		expect(offeredRemoval(undefined, { userId: 'user-7' })).toBeNull();
	});
	test('is a row of the menu only when it is offered', () => {
		const nothing = () => {};
		const base = { t: (key: string) => key, isOwn: false, canEdit: false, canDelete: false, hasFile: false, canCopyText: true, isPinned: false, isPersonalPinned: false, translatorEnabled: false, quickMentionEnabled: false, personalPinsEnabled: false, onReply: nothing, onCopyText: nothing, onEdit: nothing, onDelete: nothing };
		const ids = (more: object) => buildMessageMenu({ ...base, ...more }).map((entry) => entry.id);
		expect(ids({})).not.toContain('remove-ai');
		expect(ids({ onRemoveAi: nothing })).toContain('remove-ai');
	});
	test('says what the server answered', async () => {
		let sent: { url: string; init: RequestInit } | null = null;
		const ask = (status: number, body: unknown) => removeAiFromRoom({ server: 'http://one.example', token: 'key', fetch: (async (url: string, init: RequestInit) => { sent = { url, init }; return Response.json(body, { status }); }) as unknown as typeof fetch }, { botUserId: 7, name: 'robin' }, 'chat', 'noise');
		expect(await ask(200, { removed: true })).toEqual({ key: 'room_ai.removed', error: false });
		expect(sent!.url).toBe('http://one.example/api/server-center/ai-accounts/7/remove-from-room');
		expect(JSON.parse(String(sent!.init.body))).toEqual({ channelId: 'chat', reason: 'noise' });
		expect(await ask(200, { removed: false })).toEqual({ key: 'room_ai.remove_gone', error: false });
		expect(await ask(403, { error: "Only staff above this AI's keeper can act on it" })).toEqual({ key: 'room_ai.remove_refused', reason: "Only staff above this AI's keeper can act on it", error: true });
		expect(await ask(502, 'x')).toEqual({ key: 'room_ai.remove_failed', error: true });
		const silent = (async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
		expect(await removeAiFromRoom({ server: '', token: '', fetch: silent }, { botUserId: 7, name: 'robin' }, 'chat', 'x')).toEqual({ key: 'room_ai.remove_unsure', error: true });
	});
});
