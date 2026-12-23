import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';
import { AI_TALK_LIMITS, aiTalkSaveNoteKey, isUnreadable, readAiTalk, STRICT, USUAL_LIMITS, wrongFields } from './aiTalk';

const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');
const server = (path: string) => read(`../../../core/crates/wabi-server/src/${path}`);

describe('the setting reads as the server reads it', () => {
	const on = { ownerBotsWakeEachOther: true };

	test('what is saved is shown, whoever saved it', () => {
		expect(readAiTalk({ ...on, changedBy: 1 }, { ...USUAL_LIMITS, floorPosts: 4, changedBy: 1 })).toEqual({ on: true, membersCall: null, limits: { ...USUAL_LIMITS, floorPosts: 4 }, damaged: false });
		expect(readAiTalk({ ownerBotsWakeEachOther: false }, USUAL_LIMITS)).toEqual({ on: false, membersCall: null, limits: USUAL_LIMITS, damaged: false });
	});

	test('what makes no sense shows the strict side', () => {
		for (const odd of [null, {}, [10, 10, 6, 30], { ...USUAL_LIMITS, chainDepth: 0 }, { ...USUAL_LIMITS, floorPosts: 101 }, { ...USUAL_LIMITS, serverPostsPerMinute: '30' }]) {
			expect(readAiTalk(on, odd)).toEqual({ on: true, membersCall: null, limits: STRICT.limits, damaged: true });
		}
		for (const odd of [null, {}, { ownerBotsWakeEachOther: 'yes' }]) expect(readAiTalk(odd, USUAL_LIMITS)).toEqual({ on: false, membersCall: null, limits: USUAL_LIMITS, damaged: true });
		expect(Object.values(STRICT.limits)).toEqual([1, 1, 1, 1]);
	});

	test('whether members\' AIs may call the server\'s is off unless it clearly says on', () => {
		const members = (value: object) => { const { membersCall, damaged } = readAiTalk(value, USUAL_LIMITS); return [membersCall, damaged]; };
		expect(members({ ...on, memberAisWakeOwnerBots: true })).toEqual([true, false]);
		expect(members({ ...on, memberAisWakeOwnerBots: false })).toEqual([false, false]);
		expect(members(on)).toEqual([null, false]);
		for (const odd of ['true', 1, {}]) expect(members({ ...on, memberAisWakeOwnerBots: odd })).toEqual([false, true]);
		expect(members({ memberAisWakeOwnerBots: true })).toEqual([false, true]);
		expect(STRICT.membersCall).toBe(false);
	});

	test('the usual numbers and the ranges are those of the server', () => {
		const rust = server('bot_conversation.rs');
		expect(rust).toContain('DEFAULT: Self = Self { chain_depth: 10, floor_posts: 10, room_posts_per_minute: 6, server_posts_per_minute: 30 }');
		expect(rust).toContain('MAX_IN_A_ROW: u32 = 100;');
		expect(rust).toContain('MAX_PER_MINUTE: u32 = 600;');
		expect(AI_TALK_LIMITS.map(({ usual, max }) => [usual, max])).toEqual([[10, 100], [10, 100], [6, 600], [30, 600]]);
	});
});

test('a number that cannot be saved is pointed at', () => {
	expect(wrongFields(USUAL_LIMITS)).toEqual([]);
	for (const odd of [0, -1, 1.5, 101, null, undefined, NaN]) expect(wrongFields({ ...USUAL_LIMITS, chainDepth: odd })).toEqual(['chainDepth']);
	expect(wrongFields({ ...USUAL_LIMITS, roomPostsPerMinute: 600 })).toEqual([]);
});

test('a refusal, a lost answer and an unreadable file have their own words', () => {
	const refused = Object.assign(new Error('x'), { status: 403 });
	expect([aiTalkSaveNoteKey(refused), aiTalkSaveNoteKey(new Error('x'))]).toEqual(['ai_talk.refused', 'ai_talk.save_unknown']);
	expect([isUnreadable(Object.assign(new Error('x'), { status: 503 })), isUnreadable(refused), isUnreadable(new Error('x'))]).toEqual([true, false, false]);
	expect(read('api/admin.ts')).toMatch(/Failed to load policy: \$\{key\}`\), \{ status: res\.status \}/);
});

describe('the row', () => {
	test('is on the AI page once, and nothing else saves these settings', () => {
		const admin = read('components/AdminWorkspace.svelte');
		expect(admin.split('<AiTalkRow').length).toBe(2);
		expect(admin.slice(admin.indexOf("{:else if section === 'ai'}"), admin.indexOf("{:else if section === 'gates'}"))).toContain('<AiTalkRow />');
		for (const file of readdirSync(join(import.meta.dir, 'components/admin')).filter((name) => name.endsWith('.svelte') && name !== 'AiTalkRow.svelte')) {
			expect([file, /'(bot_wake|ai_conversation_limits)'/.test(read(`components/admin/${file}`))]).toEqual([file, false]);
		}
	});

	test('has a switch of its own for members\' AIs, and each switch saves only itself', () => {
		const row = read('components/admin/AiTalkRow.svelte');
		expect(row).toContain("save('bot_wake', { ownerBotsWakeEachOther: on }, true)");
		expect(row).toContain("save('bot_wake', { memberAisWakeOwnerBots: on }, true)");
		expect(en.ai_talk.members_hint).toContain('AI account you pay for');
		expect(en.ai_talk.paid).toContain('only that member and their own AIs');
	});

	test('its words say where, what it costs and that people are not limited, in three languages', () => {
		const text = en.ai_talk;
		for (const [part, whole] of [['own setting is “AI space”', text.hint], ['AI account of whoever runs that AI', text.hint], ['follows the server does not count', text.where], ['guest does not count', text.floor_hint], ['do not limit people', text.people]]) expect(whole).toContain(part);
		expect(text.hint).toContain(en.ai_space.ai);
		expect(es.ai_talk.hint).toContain(es.ai_space.ai);
		expect(th.ai_talk.hint).toContain(th.ai_space.ai);
		const names = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
		for (const locale of [es, th] as unknown as { ai_talk: Record<string, string> }[]) {
			expect(Object.keys(locale.ai_talk)).toEqual(Object.keys(text));
			for (const [key, value] of Object.entries(text)) expect([key, names(locale.ai_talk[key])]).toEqual([key, names(value)]);
		}
	});
});
