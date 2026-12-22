import { describe, expect, test } from 'bun:test';
import { readBotRoomAccess } from './botRoomAccess';
import { botRoomGroups, botRoomLabel, botRoomList, chooseRoom, plannedChanges } from './botRoomList';

// The rooms an owner can tick for a bot. Used by Bot rooms, and free of any request so that
// another screen can ask the same question.

const BOT = 7;

describe('the room list', () => {
	const access = readBotRoomAccess({
		botUserId: BOT,
		channels: [
			{ channelId: 'ch_plan', name: 'plan', kind: 'Planning', unprompted: false },
			{ channelId: 'ch_desk', name: 'desk', kind: 'Reception', unprompted: false },
			{ channelId: 'ch_hidden', name: 'hidden', kind: 'Forum', unprompted: true },
			{ channelId: 'ch_dm', name: 'leak', kind: 'Dm', unprompted: false }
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
		const have = rooms.filter((room) => room.granted).map((room) => room.id).sort();
		expect(have).toEqual(['ch_desk', 'ch_hidden', 'ch_plan']);
		expect(rooms.find((room) => room.id === 'ch_hidden')).toMatchObject({ name: 'hidden', type: 'forum', unprompted: true });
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
		let choices = chooseRoom({}, talk, true);
		choices = chooseRoom(choices, plan, false);
		expect(plannedChanges(rooms, choices)).toMatchObject({ add: [{ id: 'ch_talk' }], remove: [{ id: 'ch_plan' }] });
		choices = chooseRoom(chooseRoom(choices, talk, false), plan, true);
		expect(choices).toEqual({});
		// A room that was deleted while the panel was open is not sent.
		expect(plannedChanges(rooms, { ch_deleted: true })).toEqual({ add: [], remove: [] });
	});

	test('a bot that has no rooms yet, or does not exist yet, starts with every room unticked', () => {
		const fresh = botRoomList(channels, null);
		expect(fresh.map((room) => room.id)).toEqual(['ch_code', 'ch_plan', 'ch_talk']);
		expect(fresh.some((room) => room.granted || room.unprompted)).toBe(false);
	});
});

test('a room is named with its kind only when another room has the same name', () => {
	const room = (id: string, name: string, type: string) => ({ id, name, type, unprompted: false, granted: false });
	const rooms = [room('a', 'general', 'text'), room('b', 'general', 'voice'), room('c', 'plans', 'planning')];
	const say = (key: string) => key.split('.').at(-1)!;
	expect(rooms.map((one) => botRoomLabel(one, rooms, say))).toEqual(['#general (text)', '#general (voice)', '#plans']);
});
