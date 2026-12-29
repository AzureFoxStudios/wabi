import { describe, expect, test } from 'bun:test';
import { readBotRoomAccess } from './botRoomAccess';
import { botRoomGroups, botRoomLabel, botRoomList, chooseAll, chooseRoom, plannedChanges, rightsFor, rightsInAll, sameInAll, type BotRoom } from './botRoomList';

// The rooms an owner can give an AI, and what it may do in each. Free of any request, so that the
// settings of an AI and the form that connects a new one ask the same question.

const BOT = 7;

describe('the room list', () => {
	const access = readBotRoomAccess({
		botUserId: BOT,
		channels: [
			{ channelId: 'ch_plan', name: 'plan', kind: 'Planning', rights: 'answer' },
			{ channelId: 'ch_desk', name: 'desk', kind: 'Reception', rights: 'answer' },
			{ channelId: 'ch_hidden', name: 'hidden', kind: 'Forum', rights: 'unasked' },
			{ channelId: 'ch_dm', name: 'leak', kind: 'Dm', rights: 'answer' }
		],
		privateChatCount: 3
	}, BOT)!;
	const channels = [
		{ id: 'ch_talk', name: 'talk', type: 'text' },
		{ id: 'ch_plan', name: 'plan renamed', type: 'planning' },
		{ id: 'ch_code', name: 'code', type: 'lore' },
		{ id: 'dm-1-2', name: 'rosa', type: 'dm' },
		{ id: 'group-9', name: 'book club', type: 'group' },
		{ id: 'dm-3-4', name: 'odd', type: 'text' },
		{ id: 'ch_folder', name: 'Folder', type: 'category' },
		{ id: 'ch_desk', name: 'desk', type: 'reception' },
		{ id: 'ch_other_desk', name: 'other desk', type: 'reception' }
	];
	const rooms = botRoomList(channels, access);

	test('never lists a DM, a group or a folder', () => {
		expect(rooms.map((room) => room.id)).not.toContain('dm-1-2');
		expect(rooms.map((room) => room.id)).not.toContain('dm-3-4');
		expect(rooms.map((room) => room.id)).not.toContain('group-9');
		expect(rooms.map((room) => room.id)).not.toContain('ch_folder');
		expect(rooms.map((room) => room.id)).not.toContain('ch_dm');
	});

	test('every room the bot really has is listed, also one the app would not offer or does not know', () => {
		const have = rooms.filter((room) => room.rights !== 'none').map((room) => room.id).sort();
		expect(have).toEqual(['ch_desk', 'ch_hidden', 'ch_plan']);
		expect(rooms.find((room) => room.id === 'ch_hidden')).toMatchObject({ name: 'hidden', type: 'forum', rights: 'unasked' });
		expect(rooms.find((room) => room.id === 'ch_plan')!.name).toBe('plan renamed');
		expect(rooms.map((room) => room.id)).not.toContain('ch_other_desk');
	});

	test('is grouped by kind with projects first, and search narrows it by name', () => {
		expect(botRoomGroups(rooms, '').map((group) => [group.labelKey, group.rooms.map((room) => room.name)])).toEqual([
			['bot_rooms.kind_projects', ['code', 'plan renamed']],
			['channel_type.text', ['talk']],
			['channel_type.forum', ['hidden']],
			['channel_type.reception', ['desk']]
		]);
		expect(botRoomGroups(rooms, ' #TALK ').flatMap((group) => group.rooms.map((room) => room.id))).toEqual(['ch_talk']);
		expect(botRoomGroups(rooms, 'nothing like this')).toEqual([]);
	});

	test('choices are kept only where they differ from what is saved', () => {
		const talk = rooms.find((room) => room.id === 'ch_talk')!, plan = rooms.find((room) => room.id === 'ch_plan')!;
		let choices = chooseRoom({}, talk, 'read');
		choices = chooseRoom(choices, plan, 'none');
		expect(plannedChanges(rooms, choices)).toEqual([{ id: 'ch_plan', from: 'answer', to: 'none' }, { id: 'ch_talk', from: 'none', to: 'read' }]);
		choices = chooseRoom(chooseRoom(choices, talk, 'none'), plan, 'answer');
		expect(choices).toEqual({});
		// A room that was deleted while the panel was open is not sent.
		expect(plannedChanges(rooms, { ch_deleted: 'answer' })).toEqual([]);
	});

	test('a bot that has no rooms yet, or does not exist yet, starts with every room off', () => {
		const fresh = botRoomList(channels, null);
		expect(fresh.map((room) => room.id)).toEqual(['ch_code', 'ch_plan', 'ch_talk']);
		expect(fresh.every((room) => room.rights === 'none')).toBe(true);
	});
});

test('a room is named with its kind only when another room has the same name', () => {
	const room = (id: string, name: string, type: string) => ({ id, name, type, rights: 'none' as const });
	const rooms = [room('a', 'general', 'text'), room('b', 'general', 'voice'), room('c', 'plans', 'planning')];
	const say = (key: string) => key.split('.').at(-1)!;
	expect(rooms.map((one) => botRoomLabel(one, rooms, say))).toEqual(['#general (text)', '#general (voice)', '#plans']);
});

describe('one choice for all channels', () => {
	const room = (id: string, type: string): BotRoom => ({ id, name: id, type, rights: 'none' });
	const rooms = [room('talk', 'text'), room('news', 'announcement'), room('table', 'voice'), room('ideas', 'forum')];

	test('gives no channel more than was chosen, and picks nobody to post announcements', () => {
		expect(chooseAll(rooms, 'answer')).toEqual({ talk: 'answer', news: 'read', table: 'answer', ideas: 'answer' });
		// A voice room has no read only.
		expect(chooseAll(rooms, 'read')).toEqual({ talk: 'read', news: 'read', ideas: 'read' });
		expect(rightsInAll(room('table', 'voice'), 'read')).toBe('none');
		expect(chooseAll(rooms, 'none')).toEqual({});
	});

	test('says which one it is, and nothing when they differ', () => {
		for (const rights of ['none', 'read', 'answer', 'unasked'] as const) expect(sameInAll(rooms, chooseAll(rooms, rights))).toBe(rights);
		expect(sameInAll(rooms, { ...chooseAll(rooms, 'answer'), talk: 'read' })).toBeNull();
		expect(sameInAll(rooms, { ...chooseAll(rooms, 'answer'), news: 'answer' })).toBeNull();
	});

	test('each kind of channel offers only what the server takes there', () => {
		expect(rightsFor('text')).toEqual(['none', 'read', 'answer', 'unasked']);
		expect(rightsFor('voice')).toEqual(['none', 'answer', 'unasked']);
		expect(rightsFor('announcement')).toEqual(['none', 'read', 'answer']);
		expect(rightsFor('announcement', true)).toEqual(['none', 'read']);
	});
});
