import { expect, test } from 'bun:test';
import { buildDefaultUploadAlbumName, getMediaAlbumScope } from './fileHandlers';

test('albums of a group are filed like those of a private chat, where everything that lists them looks', () => {
	expect(getMediaAlbumScope({ type: 'group', id: 'group-1' })).toEqual({ scopeType: 'dm', scopeId: 'group-1' });
	expect(getMediaAlbumScope({ type: 'dm', id: 'dm-1' })).toEqual({ scopeType: 'dm', scopeId: 'dm-1' });
	expect(getMediaAlbumScope({ type: 'text', id: 'ch_1' })).toEqual({ scopeType: 'channel', scopeId: 'ch_1' });
	expect(getMediaAlbumScope(undefined)).toBeNull();
});

test('the suggested name of an album takes the first words, never covered ones and never the command', () => {
	const name = (typed: string, covered = false) => buildDefaultUploadAlbumName('garden', typed, covered);
	expect(name('the pond in May')).toBe('garden - the pond in May');
	expect(name('/me digs')).toBe('garden - digs');
	expect(name('it was ||the butler||')).toBe('garden - it was •••');
	expect([name('/spoiler the butler'), name('the butler', true), name('')]).toEqual(['garden', 'garden', 'garden']);
});
