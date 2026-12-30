import { expect, test } from 'bun:test';
import { takesMessages } from './channelGlyph';

const taken = (kinds: Array<string | undefined>, role: string | undefined) => kinds.filter((kind) => takesMessages(kind, role));

test('a message can go to a room, not to a folder or a page', () => {
	expect(taken(['text', 'planning', 'dm', 'group', undefined], 'member')).toHaveLength(5);
	expect(taken(['category', 'wiki', 'forum', 'gallery', 'voice', 'reception'], 'owner')).toEqual([]);
});

test('announcements take a message from staff only', () => {
	for (const role of ['owner', 'admin', 'mod']) expect(takesMessages('announcement', role)).toBe(true);
	for (const role of ['member', undefined]) expect(takesMessages('announcement', role)).toBe(false);
});
