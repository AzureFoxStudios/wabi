import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { AI_WORK_LIMITS, readWorkLimits, STRICT_WORK_LIMITS, USUAL_WORK_LIMITS, wrongWorkFields } from './botSurfaceLimits';

const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');

test('reads the numbers as the server does', () => {
	expect(readWorkLimits({ forumWaitAfter: 5, writesPerMinutePerRoom: 30, changedBy: 1 })).toEqual({ limits: { forumWaitAfter: 5, writesPerMinutePerRoom: 30 }, damaged: false });
	for (const bad of [null, 'x', [], {}, { forumWaitAfter: 5 }, { forumWaitAfter: 0, writesPerMinutePerRoom: 5 }, { forumWaitAfter: 5, writesPerMinutePerRoom: 601 }])
		expect(readWorkLimits(bad)).toEqual({ limits: STRICT_WORK_LIMITS, damaged: true });
});

test('says which number cannot be saved', () => {
	expect(wrongWorkFields({ forumWaitAfter: 1, writesPerMinutePerRoom: 600 })).toEqual([]);
	for (const bad of [0, 101, 2.5, null, undefined, '5', Number.NaN]) expect(wrongWorkFields({ forumWaitAfter: bad, writesPerMinutePerRoom: 5 })).toEqual(['forumWaitAfter']);
});

test('has the usual numbers and ranges of the server', () => {
	const server = read('../../../core/crates/wabi-server/src/bot_surface_limits.rs');
	expect(server).toContain(`DEFAULT: Self = Self { forum_wait_after: ${USUAL_WORK_LIMITS.forumWaitAfter}, writes_per_minute_per_room: ${USUAL_WORK_LIMITS.writesPerMinutePerRoom} }`);
	const talk = read('../../../core/crates/wabi-server/src/bot_conversation.rs');
	expect(talk).toContain(`MAX_IN_A_ROW: u32 = ${AI_WORK_LIMITS[0].max};`);
	expect(talk).toContain(`MAX_PER_MINUTE: u32 = ${AI_WORK_LIMITS[1].max};`);
	for (const { field, usual } of AI_WORK_LIMITS) expect(USUAL_WORK_LIMITS[field]).toBe(usual);
});

test('stands once in Admin, on the AI page under the limits for AIs that talk', () => {
	const admin = read('components/AdminWorkspace.svelte');
	expect(admin.split('<BotSurfaceLimitsRow').length).toBe(2);
	expect(admin).toMatch(/<AiTalkRow \/>\s*<BotSurfaceLimitsRow \/>/);
	const texts = ['en', 'es', 'th'].map((locale) => JSON.parse(read(`i18n/locales/${locale}.json`)).ai_work);
	for (const key of Object.keys(texts[0])) expect(new Set(texts.map((text) => text[key])).size).toBe(3);
});
