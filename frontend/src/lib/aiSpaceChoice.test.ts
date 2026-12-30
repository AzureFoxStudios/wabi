import { describe, expect, test } from 'bun:test';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';
import {
	canMarkRooms, canCarryMark, canReset, markWarning, parseRoomAiSpace, parseServerAiSpaces, planSave, resetAiSpaces, roomAiNotice,
	roomChoiceOptions, roomsChangedByDefault, saveProblem, saveRoomAiSpace, saveServerAiSpaceDefault, type AiBot, type RoomAiSpace
} from './aiSpaceChoice';

type Locale = { ai_space: Record<string, string> };
const words = (en as unknown as Locale).ai_space;
const t = (key: string, options?: { values?: Record<string, string | number> }) => {
	const text = words[key.replace('ai_space.', '')];
	if (!text) throw new Error(`missing ${key}`);
	return text.replace(/\{(\w+)\}/g, (_, name) => String(options?.values?.[name]));
};
const bots = [{ userId: 4, username: 'helper-bot' }];
const wire = { channelId: 'ch_1', mode: null, effective: 'ai', follows: 'ai', followsRoom: false, unreadable: false, adminsMayMark: true, bots };

describe('reading what the server says', () => {
	test('a plain answer', () => {
		expect(parseRoomAiSpace(wire)).toEqual({ state: 'ready', choice: '', effective: 'ai', follows: 'ai', followsRoom: false, adminsMayMark: true, bots });
	});
	test('anything unclear is unknown, never an AI space', () => {
		for (const value of [null, 'x', {}, { error: 'no' }, { ...wire, effective: 'robots' }, { ...wire, mode: 'x' }, { ...wire, follows: undefined }]) {
			expect(parseRoomAiSpace(value)).toEqual({ state: 'unknown' });
		}
		expect(parseServerAiSpaces({ error: 'no' })).toEqual({ state: 'unknown' });
	});
	test('a room that never carries a mark, and marks that cannot be read', () => {
		expect(parseRoomAiSpace({ channelId: 'dm-1-2', effective: null })).toEqual({ state: 'none' });
		expect(parseRoomAiSpace({ ...wire, unreadable: true, effective: 'human', follows: undefined }).state).toBe('unreadable');
		expect(parseServerAiSpaces({ unreadable: true, default: null, rooms: {} }).state).toBe('unreadable');
	});
});

describe('who sees the control', () => {
	test('the owner always, an admin only on a real yes, nobody else', () => {
		for (const value of [true, false, undefined]) expect(canMarkRooms('owner', value)).toBe(true);
		expect(canMarkRooms('admin', true)).toBe(true);
		for (const value of [false, undefined, 'yes']) expect(canMarkRooms('admin', value)).toBe(false);
		for (const role of ['moderator', 'member', 'guest', undefined]) expect(canMarkRooms(role, true)).toBe(false);
	});
	test('only the owner resets, and only when the marks cannot be read', () => {
		expect(canReset('owner', 'unreadable')).toBe(true);
		expect(canReset('admin', 'unreadable')).toBe(false);
		expect(canReset('owner', 'ready')).toBe(false);
	});
	test('conversations, folders and the Welcome room carry no mark', () => {
		expect(['dm', 'group', 'category', 'reception'].some(canCarryMark)).toBe(false);
		expect(['text', 'voice', 'forum', 'wiki', undefined].every(canCarryMark)).toBe(true);
	});
});

describe('words before and after a change', () => {
	test('the first choice says what it follows and what that is now', () => {
		expect(roomChoiceOptions(t, { follows: 'ai', followsRoom: false })[0].label).toBe('Follow the server (now: AI space)');
		expect(roomChoiceOptions(t, { follows: 'human', followsRoom: true })[0].label).toContain('voice room');
	});
	test('closing names the bots that lose access; opening says what becomes readable', () => {
		expect(markWarning(t, 'ai', 'human', bots)).toContain('helper-bot');
		expect(markWarning(t, 'ai', 'human', [])).not.toContain('{');
		const open = markWarning(t, 'human', 'ai', bots)!;
		for (const part of ['wiki pages', 'cards', 'gallery works', 'files']) expect(open).toContain(part);
		expect(markWarning(t, 'ai', 'ai', bots)).toBeNull();
	});
	test('the notices promise only what the server does', () => {
		const notice = (state: Partial<RoomAiSpace>) => roomAiNotice(t, { ...parseRoomAiSpace(wire), ...state } as RoomAiSpace, true)!;
		const human = notice({ effective: 'human' } as Partial<RoomAiSpace>);
		expect(human.short).toBe('Human space');
		for (const part of ['cannot read or write here', 'anyone who has their link', 'runs this server', 'their own']) expect(human.body).toContain(part);
		expect(human.shutOut).toBe(true);
		expect(notice({}).body).toContain('runs this server');
		expect(roomAiNotice(t, { state: 'unknown' }, true)).toBeNull();
		expect(roomAiNotice(t, { state: 'none' }, true)).toBeNull();
		for (const text of Object.values(words)) expect(text).not.toMatch(/\bno AI\b|AI-free|\bprivate\b(?! chats)|encrypted/i);
	});
	test('"AI space" is only said on a server that has an AI; a human space always says so', () => {
		const notice = (effective: 'ai' | 'human', anyAi: boolean, inRoom: AiBot[] = []) => roomAiNotice(t, { ...parseRoomAiSpace(wire), effective, bots: inRoom } as RoomAiSpace, anyAi)?.short;
		expect([notice('ai', false), notice('ai', true), notice('ai', false, bots)]).toEqual([undefined, 'AI space', 'AI space']);
		expect([notice('human', false), notice('human', true)]).toEqual(['Human space', 'Human space']);
	});
	test('every text exists in Spanish and Thai, translated', () => {
		for (const other of [es, th] as unknown as Locale[]) {
			expect(Object.keys(other.ai_space).sort()).toEqual(Object.keys(words).sort());
			for (const [key, text] of Object.entries(words)) {
				expect(other.ai_space[key]).not.toBe(text);
				expect(other.ai_space[key].match(/\{\w+\}/g)?.sort()).toEqual(text.match(/\{\w+\}/g)?.sort());
			}
		}
	});
});

describe('saving', () => {
	test('a lost answer is not called a failure to save', () => {
		expect(saveProblem(t, new TypeError('Failed to fetch'))).toContain('may or may not be saved');
		expect(saveProblem(t, Object.assign(new Error('Only the server owner'), { status: 403 }))).toBe('Only the server owner');
		expect(saveProblem(t, Object.assign(new Error(''), { status: 503 }))).toBe('The AI setting was not saved.');
	});
	test('opening many rooms, or a reset, says what becomes readable', () => {
		for (const key of ['default_open', 'reset_body']) for (const part of ['wiki pages', 'cards', 'gallery works', 'files']) expect(words[key]).toContain(part);
	});
	test('without the confirmation nothing at all is saved', async () => {
		expect(await planSave({ gate: true, mark: true, warning: 'careful' }, async () => false)).toBeNull();
	});
	test('the gate first, then the mark; a gate alone asks nothing', async () => {
		let asked = 0;
		const ask = async () => { asked += 1; return true; };
		expect(await planSave({ gate: true, mark: true, warning: 'careful' }, ask)).toEqual(['gate', 'ai_space']);
		expect(asked).toBe(1);
		expect(await planSave({ gate: true, mark: false, warning: null }, ask)).toEqual(['gate']);
		expect(await planSave({ gate: false, mark: true, warning: null }, ask)).toEqual(['ai_space']);
		expect(asked).toBe(1);
	});
	test('only rooms that follow the server count for a server-wide change', () => {
		const spaces = parseServerAiSpaces({
			unreadable: false, default: 'ai', adminsMayMark: true,
			rooms: {
				a: { mode: null, effective: 'ai', followsServer: true },
				b: { mode: 'ai', effective: 'ai', followsServer: false },
				c: { mode: null, effective: 'human', followsServer: false }
			}
		});
		expect(roomsChangedByDefault(spaces, 'human')).toBe(1);
		expect(roomsChangedByDefault(spaces, 'ai')).toBe(0);
	});
	test('the requests are exactly what the server takes, and a refusal keeps the server\'s words', async () => {
		const sent: [string, string | undefined, unknown][] = [];
		let status = 200;
		const request = {
			server: 'https://wabi.example', token: 'made-up',
			fetch: (async (url: string, init: RequestInit) => {
				sent.push([url, init.method, init.body ? JSON.parse(String(init.body)) : undefined]);
				return new Response(JSON.stringify(status === 200 ? {} : { error: 'The owner has not allowed admins to mark rooms' }), { status });
			}) as unknown as typeof fetch
		};
		await saveRoomAiSpace(request, 'ch_1', 'human');
		await saveRoomAiSpace(request, 'ch_1', '');
		await saveServerAiSpaceDefault(request, 'human');
		await resetAiSpaces(request);
		const base = 'https://wabi.example/api/server-center';
		expect(sent).toEqual([
			[`${base}/ai-spaces/ch_1`, 'PUT', { mode: 'human' }],
			[`${base}/ai-spaces/ch_1`, 'PUT', { mode: null }],
			[`${base}/ai-spaces-default`, 'PUT', { mode: 'human' }],
			[`${base}/ai-spaces/reset`, 'POST', undefined]
		]);
		for (status of [403, 503]) await expect(saveRoomAiSpace(request, 'ch_1', 'ai')).rejects.toThrow('The owner has not allowed admins to mark rooms');
	});
});
