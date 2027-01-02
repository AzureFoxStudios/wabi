import { expect, test } from 'bun:test';
import en from '../i18n/locales/en.json';
import es from '../i18n/locales/es.json';
import th from '../i18n/locales/th.json';
import { shortcutsFor, WORDY, type OfficeTool } from './officeShortcuts';

const tools: OfficeTool[] = ['sheets', 'documents', 'present'];

test('every tool lists its own keys and the keys that work everywhere', () => {
	for (const tool of tools) {
		const groups = shortcutsFor(tool, false);
		expect(groups.at(-1)!.title).toBe('Everywhere in the editor');
		for (const group of groups) {
			expect(group.rows.length).toBeGreaterThan(0);
			for (const row of group.rows) { expect(row.keys.length).toBeGreaterThan(0); expect(row.action.length).toBeGreaterThan(3); }
		}
	}
});

test('Mod is Ctrl, or the command key on a Mac, with Alt as Option', () => {
	const all = (mac: boolean) => shortcutsFor('documents', mac).flatMap((group) => group.rows.map((row) => row.keys)).join(' | ');
	expect(all(false)).toContain('Ctrl+K');
	expect(all(false)).not.toContain('Mod');
	expect(all(true)).toContain('⌘+K');
	expect(all(true)).toContain('Option+1');
	expect(all(true)).not.toContain('Ctrl');
});

test('no key is listed twice within one tool', () => {
	for (const tool of tools) {
		const keys = shortcutsFor(tool, false).flatMap((group) => group.rows.map((row) => row.keys));
		expect(new Set(keys).size).toBe(keys.length);
	}
});

test('the lists are there in every language, and the English ones say what the code says', () => {
	const say = (file: object) => (key: string) => {
		const found = key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], file);
		if (typeof found !== 'string') throw new Error(`no ${key}`);
		return found;
	};
	for (const tool of tools) {
		expect(shortcutsFor(tool, false, say(en))).toEqual(shortcutsFor(tool, false));
		for (const file of [es, th]) {
			const groups = shortcutsFor(tool, false, say(file)), plain = shortcutsFor(tool, false);
			groups.forEach((group, g) => group.rows.forEach((row, r) => {
				const own = plain[g].rows[r];
				expect(row.action).not.toBe(own.action);
				// Keys described with words are translated, names of keys stay.
				expect([own.keys, row.keys === own.keys]).toEqual([own.keys, !WORDY.test(own.keys)]);
			}));
		}
	}
});
