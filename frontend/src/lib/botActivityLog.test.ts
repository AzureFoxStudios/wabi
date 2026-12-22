import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';
import { botLogSaveNoteKey, keepsPrivateChatIds } from './botActivityLog';

const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');

describe('the bot activity log setting', () => {
	test('only a real true keeps the ids', () => {
		expect(keepsPrivateChatIds({ keepPrivateChatIds: true })).toBe(true);
		for (const odd of [{ keepPrivateChatIds: 'true' }, { keepPrivateChatIds: 1 }, {}, null, true]) expect(keepsPrivateChatIds(odd)).toBe(false);
	});

	test('a refusal and a lost answer have their own words', () => {
		expect(botLogSaveNoteKey(Object.assign(new Error('x'), { status: 403 }))).toBe('pc.botlog_refused');
		expect(botLogSaveNoteKey(new Error('x'))).toBe('pc.botlog_error');
	});

	test('it is a row of its own under the privacy page and asks for no password', () => {
		expect(read('components/AdminCenterStage.svelte')).toMatch(/section === 'privacy'\}[\s\S]{0,120}<PrivacyCenter \/><BotActivityLogRow \/>/);
		expect(read('components/admin/BotActivityLogRow.svelte')).not.toContain('requestStepupToken');
		expect(read('components/admin/PrivacyCenter.svelte')).not.toContain('BotActivityLogRow');
		for (const list of ['api/admin.ts', 'api/types.ts']) expect(read(list)).toContain("'bot_activity_log'");
	});

	test('the words say what stays readable, in three languages', () => {
		for (const part of ['whoever runs the machine', 'earlier entries', 'refusal reason']) expect(en.pc.botlog_hint).toContain(part);
		expect(en.pc.botlog_hint).not.toMatch(/not (stored|recorded)/);
		const keys = (locale: { pc: object }) => Object.keys(locale.pc).filter((key) => key.startsWith('botlog_'));
		for (const locale of [es, th]) {
			expect(keys(locale)).toEqual(keys(en));
			expect(locale.pc.botlog_hint).not.toBe(en.pc.botlog_hint);
		}
	});
});
