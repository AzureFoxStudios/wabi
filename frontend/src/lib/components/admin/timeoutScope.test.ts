import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { caseActionScopeKey, liftedMessage, safetyActionScopeKey } from './timeoutScope';

const locale = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, `../../i18n/locales/${name}.json`), 'utf8')) as Record<string, Record<string, string>>;

test('only a timeout and its lift get a line about their reach', () => {
	expect(caseActionScopeKey('channel_timeout')).toBe('mod.scope_timeout');
	expect(caseActionScopeKey('lift_channel_timeout')).toBe('mod.scope_lift_timeout');
	for (const kind of ['channel_ban', 'server_ban', 'lift_channel_ban', undefined] as const) expect(caseActionScopeKey(kind)).toBeNull();
	expect(safetyActionScopeKey('timeout')).toBe('safety.scope_timeout');
	expect(safetyActionScopeKey('ban')).toBeNull();
});

test('a lift says how many it ended, and nothing for an older server', () => {
	expect(liftedMessage(2)).toEqual({ key: 'mod.timeouts_lifted', values: { count: 2 } });
	expect(liftedMessage(0)?.key).toBe('mod.timeouts_lifted_none');
	for (const none of [undefined, null, '2', -1, 1.5]) expect(liftedMessage(none)).toBeNull();
});

test('the words are there in every language, and old history keeps its label', () => {
	const [en, es, th] = ['en', 'es', 'th'].map(locale);
	for (const [section, key] of [['mod', 'opt_channel_timeout'], ['mod', 'scope_timeout'], ['mod', 'scope_lift_timeout'], ['mod', 'timeouts_lifted'], ['mod', 'timeouts_lifted_none'], ['safety', 'scope_timeout']]) {
		for (const other of [es, th]) expect(other[section][key], `${section}.${key}`).not.toBe(en[section][key]);
	}
	expect(en.mod.opt_channel_timeout).toContain('all community channels');
	expect(en.mod.opt_channel_timeout).not.toContain('this channel');
	expect(en.mod.scope_timeout).toContain('not even to listen');
	expect(en.safety.scope_timeout).toContain('private chat');
	expect(en.mod.action_channel_timeout).toBe('Channel timeout');
});
