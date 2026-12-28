import { describe, expect, test } from 'bun:test';
import { buildPushChannelRows, groupPushChannels, pushChannelsInFolder } from './pushChannels';
import type { Channel } from '$lib/socket-types';

function channel(partial: Partial<Channel> & Pick<Channel, 'id'>): Channel {
	return { createdAt: 0, ...partial } as Channel;
}

describe('buildPushChannelRows', () => {
	test('lists server channels and groups, and never DMs or categories', () => {
		const rows = buildPushChannelRows([
			channel({ id: 'dm-user-2', type: 'dm', name: 'Ada' }),
			channel({ id: 'group-team', type: 'group', name: 'Testers' }),
			channel({ id: 'ch_general', type: 'text', name: 'general' }),
			channel({ id: 'ch_talk', type: 'voice', name: 'Talk' }),
			channel({ id: 'ch_meta', type: 'category', name: 'Meta' })
		]);
		expect(rows.map((row) => row.id)).toEqual(['ch_general', 'ch_talk', 'group-team']);
	});

	test('the row chip is the channel type', () => {
		const rows = buildPushChannelRows([
			channel({ id: 'ch_general', type: 'text', name: 'general' }),
			channel({ id: 'ch_talk', type: 'voice', name: 'Talk' }),
			channel({ id: 'group-team', type: 'group', name: 'Testers' })
		]);
		expect(rows.map((row) => row.type)).toEqual(['text', 'voice', 'group']);
	});

	test('labels come from the channel name and fall back to the id', () => {
		const named = buildPushChannelRows([
			channel({ id: 'ch_general', type: 'text', name: '  general  ' })
		]);
		expect(named[0].label).toBe('general');

		const blank = buildPushChannelRows([
			channel({ id: 'ch_x', type: 'text', name: '   ' })
		]);
		expect(blank[0].label).toBe('ch_x');
	});

	test('rows sort alphabetically with the id breaking ties', () => {
		const rows = buildPushChannelRows([
			channel({ id: 'ch_2', type: 'text', name: 'bo' }),
			channel({ id: 'ch_1', type: 'text', name: 'Alpha' }),
			channel({ id: 'ch_3', type: 'text', name: 'bo' })
		]);
		expect(rows.map((row) => row.id)).toEqual(['ch_1', 'ch_2', 'ch_3']);
	});
});

describe('groupPushChannels', () => {
	const list = [
		channel({ id: 'f_sabi', type: 'category', name: 'Sabi' }),
		channel({ id: 'f_home', type: 'category', name: 'Home' }),
		channel({ id: 'f_empty', type: 'category', name: 'Attic' }),
		channel({ id: 'sabi', type: 'planning', name: 'sabi', parentId: 'f_sabi' }),
		channel({ id: 'sabi_forum', type: 'forum', name: 'sabi-forum', parentId: 'f_sabi' }),
		channel({ id: 'kitchen', type: 'text', name: 'Kitchen', parentId: 'f_home' }),
		channel({ id: 'dishes', type: 'text', name: 'dishes', parentChannelId: 'kitchen' }),
		channel({ id: 'general', type: 'text', name: 'general' }),
		channel({ id: 'dm-1', type: 'dm', name: 'Ada', parentId: 'f_home' })
	];
	const seen = (query = '') => groupPushChannels(list, query).map((group) => [group.label, group.rows.map((row) => row.id), group.whole]);

	test('channels stand under their folder, a thread under the folder of its channel, the rest last', () => {
		expect(seen()).toEqual([
			['Home', ['dishes', 'kitchen'], true],
			['Sabi', ['sabi', 'sabi_forum'], true],
			['', ['general'], true]
		]);
	});

	test('a search finds names however they are written, and says when a folder is not shown whole', () => {
		expect(seen('SABI forum')).toEqual([['Sabi', ['sabi_forum'], false]]);
		expect(seen('#kit')).toEqual([['Home', ['kitchen'], false]]);
		expect(seen('  ')).toEqual(seen());
		expect(seen('nowhere')).toEqual([]);
	});

	test('a folder that matches keeps all its channels, so its switch stays', () => {
		expect(seen('home')).toEqual([['Home', ['dishes', 'kitchen'], true]]);
	});

	test('a broken or circular parent is no folder', () => {
		const odd = [channel({ id: 'a', type: 'text', name: 'a', parentId: 'b' }), channel({ id: 'b', type: 'text', name: 'b', parentId: 'a' }), channel({ id: 'c', type: 'text', name: 'c', parentId: 'gone' })];
		expect(groupPushChannels(odd).map((group) => [group.id, group.rows.length])).toEqual([[null, 3]]);
	});

	test('the switch of a folder names every channel in it, never a direct message', () => {
		expect(pushChannelsInFolder(list, 'f_home')).toEqual(['dishes', 'kitchen']);
		expect(pushChannelsInFolder(list, 'f_empty')).toEqual([]);
	});
});
