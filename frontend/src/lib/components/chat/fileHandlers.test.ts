import { expect, test } from 'bun:test';
import { getMediaAlbumScope } from './fileHandlers';

test('albums of a group are filed like those of a private chat, where everything that lists them looks', () => {
	expect(getMediaAlbumScope({ type: 'group', id: 'group-1' })).toEqual({ scopeType: 'dm', scopeId: 'group-1' });
	expect(getMediaAlbumScope({ type: 'dm', id: 'dm-1' })).toEqual({ scopeType: 'dm', scopeId: 'dm-1' });
	expect(getMediaAlbumScope({ type: 'text', id: 'ch_1' })).toEqual({ scopeType: 'channel', scopeId: 'ch_1' });
	expect(getMediaAlbumScope(undefined)).toBeNull();
});
