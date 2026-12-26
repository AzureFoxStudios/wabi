import { describe, expect, test } from 'bun:test';
import { codeReferenceText, parseCodeReferences, readableCodeReferences } from './codeReferences';

const rooms = [
	{ id: 'ch_1', name: 'chat', type: 'text' },
	{ id: 'ch_2', name: 'wabi', type: 'lore' },
	{ id: 'ch_3', name: 'My game', type: 'lore' },
	{ id: 'ch_4', name: 'twin', type: 'lore' },
	{ id: 'ch_5', name: 'twin', type: 'lore' }
];

describe('code references', () => {
	test('what is written finds the same file again, from any room', () => {
		for (const room of rooms.filter((entry) => entry.type === 'lore')) {
			for (const path of ['src/app.ts', 'docs/My plan (old).md', 'a/50%, done;.txt', 'สวัสดี/ไฟล์.md', 'x/[id]/@me#1.ts', 'odd:12', 'what?', 'end.']) {
				const text = codeReferenceText(room, path, rooms);
				for (const message of [text, `see ${text} please`, `(${text})`, `${text}.`]) {
					expect(parseCodeReferences(message, rooms, 'ch_1'), message).toEqual([{ path, channelId: room.id, startLine: undefined, endLine: undefined }]);
				}
				expect(parseCodeReferences(`${text}:12-20`, rooms, 'ch_1')).toEqual([{ path, channelId: room.id, startLine: 12, endLine: 20 }]);
			}
		}
	});
	test('a short one means the project it is written in', () => {
		expect(parseCodeReferences('^c/src/app.ts:7', rooms, 'ch_2')).toEqual([{ path: 'src/app.ts', channelId: 'ch_2', startLine: 7, endLine: undefined }]);
		expect(parseCodeReferences('^c/src/app.ts:7', rooms, 'ch_1')).toEqual([]);
	});
	test('no link to a project that is closed, unclear or no project, out of it, or inside code', () => {
		for (const text of ['^c/#secret/a.ts', '^c/#twin/a.ts', '^c/#chat/a.ts', '^c/#wabi/../a.ts', '^c/#wabi/%2E%2E/a.ts', '`^c/#wabi/a.ts`', '```\n^c/#wabi/a.ts\n```', 'x^c/#wabi/a.ts']) expect(parseCodeReferences(text, rooms, 'ch_1'), text).toEqual([]);
	});
});

test('people read the path as it is', () => {
	const text = `see ${codeReferenceText(rooms[1], 'docs/My plan (old).md', rooms)}:3 and ^c/a_b.ts`;
	expect(readableCodeReferences(text, (path) => `[${path}]`)).toBe('see [docs/My plan (old).md:3] and [a_b.ts]');
});
