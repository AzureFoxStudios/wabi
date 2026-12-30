/** What stays on this device of a message in a channel that is followed on another server. */
import { afterEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { followedChannelSnapshots, followSnapshots, recordFollowedMessageActivity, syncFollowedChannelSnapshot } from './followingSnapshots';

const place = { serverUrl: 'https://club.example', serverName: 'Club', channel: { id: 'news', name: 'news', type: 'text' as const } };
const message = (id: string, text: string) => ({ id, user: 'iris', text, timestamp: Number(id), type: 'text' }) as never;
const kept = () => get(followedChannelSnapshots)[0].previewMessages.map((one) => one.text);
afterEach(() => followSnapshots.set({}));

test('hidden words are not kept, and a cut in the middle of them shows nothing', () => {
	syncFollowedChannelSnapshot(place.serverUrl, place.serverName, place.channel, [message('1', 'It was ||the butler||, of course')], 1);
	expect(kept()).toEqual(['It was •••, of course']);
	// The 240th sign is one of the hidden words.
	recordFollowedMessageActivity({ ...place, message: message('2', `${'He walked on. '.repeat(16)}||the butler did it, and nobody knew|| the end`) });
	expect(kept()[1]).toEndWith('He walked on. ••• the end');
	recordFollowedMessageActivity({ ...place, message: message('3', 'x'.repeat(500)) });
	expect(kept()[2]).toHaveLength(240);
});
