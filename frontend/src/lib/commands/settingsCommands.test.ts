import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { getMatchingCommands } from '$lib/commands';
import { SETTINGS_PAGES } from '$lib/components/settings/settingsFrame';
import { THEMES } from '$lib/theme/themes';
import { QUICK_SETTINGS, QUICK_WORDS, quickSetting, type QuickVerb } from './quickSettings';
import { BACKGROUNDS, CHAT_TEXT_PX, isSettingsCommand, readSettingsCommand as read, settingsCommandIsComplete as complete } from './settingsCommands';

(await import('$lib/i18n')).initI18n();
const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const choices = (input: string) => getMatchingCommands(input).map((command) => command.choice ?? command.name);

describe('what was typed', () => {
	test('the four examples', () => {
		expect(read('/settings')).toEqual({ kind: 'open', tab: null });
		expect(read('/appearance -joker')).toEqual({ kind: 'theme', id: 'joker', name: 'Joker' });
		expect(read('/font 16')).toEqual({ kind: 'size', scale: 16 / 15, words: 'pixels' });
		expect(read('/UI size -XBig')).toEqual({ kind: 'interface', size: 1.25 });
	});

	test('/appearance alone opens Appearance, and /settings takes a page', () => {
		expect(read('/appearance')).toEqual({ kind: 'open', tab: 'appearance' });
		expect(read('/APPEARANCE  ')).toEqual({ kind: 'open', tab: 'appearance' });
		expect(read('/settings appearance')).toEqual({ kind: 'open', tab: 'appearance' });
		expect(read('/settings Audio & Video')).toEqual({ kind: 'open', tab: 'audio' });
		expect(read('/settings my-ai')).toEqual({ kind: 'open', tab: 'my_ai' });
		expect(read('/settings desktop')).toMatchObject({ kind: 'problem', problem: 'page' });
	});

	test('every theme and every moving background can be picked by name', () => {
		for (const theme of Object.values(THEMES)) {
			for (const name of [theme.name, theme.name.toUpperCase(), `-${theme.name.replaceAll(' ', '-')}`]) expect(read(`/appearance ${name}`)).toEqual({ kind: 'theme', id: theme.id, name: theme.name });
		}
		for (const { id, name } of BACKGROUNDS) expect(read(`/appearance -background ${name}`)).toEqual({ kind: 'background', id, name });
		expect(read('/appearance -cyberpunk-grid')).toMatchObject({ kind: 'background', id: 'cyberpunk-grid' });
		expect(read('/appearance -background off')).toMatchObject({ kind: 'background', id: 'none' });
		expect(read('/appearance -background')).toEqual({ kind: 'open', tab: 'appearance' });
	});

	test('sizes stay inside what Settings allows', () => {
		const size = (input: string) => { const command = read(input); return command?.kind === 'size' ? command.scale : command?.kind === 'interface' ? command.size : command?.kind === 'problem' ? command.problem : command; };
		expect(size('/font 13')).toBeCloseTo(13 / 15);
		expect(size('/font 22px')).toBeCloseTo(22 / 15);
		expect(size('/font16')).toBeCloseTo(16 / 15);
		expect(size('/font 110%')).toBeCloseTo(1.1);
		expect(size('/font reset')).toBe(1);
		for (const wrong of ['12', '23', '0', '160', '1e1', 'abc', '84%']) expect(size(`/font ${wrong}`)).toBe('pixels');
		for (const [name, scale] of Object.entries({ small: 0.9, normal: 1, big: 1.12, xbig: 1.25, xxbig: 1.5, 'x-large': 1.25, 125: 1.25, '85%': 0.85 })) {
			expect(size(`/ui size -${name}`)).toBe(scale);
			expect(size(`/UI ${name}`)).toBe(scale);
		}
		for (const wrong of ['16', '151%', 'giant', '84']) expect(size(`/ui size ${wrong}`)).toBe('size');
	});

	test('a mistyped one is still kept back; other text is not touched', () => {
		for (const input of ['/appearance -jokr', '/font huge!', '/ui size', '/settings nowhere', '/appearence -joker', ' /Font 16', '/appearance-joker', '/ui-size xbig']) expect([input, isSettingsCommand(input)]).toEqual([input, true]);
		expect(read('/appearence -joker')).toMatchObject({ kind: 'theme', id: 'joker' });
		for (const input of ['/fonts', '/uid', '/settings/page', '/me /font 16', 'font 16', '/', '', '/pay 5', '/uninstall']) expect([input, isSettingsCommand(input)]).toEqual([input, false]);
	});
});

const verbs = Object.keys(QUICK_SETTINGS) as QuickVerb[];

describe('the quick settings', () => {
	test('every choice can be typed, with or without the dash, in capitals or not', () => {
		for (const verb of verbs) {
			for (const choice of quickSetting(verb).choices()) {
				for (const typed of [`/${verb} -${choice.name}`, `/${verb.toUpperCase()} ${choice.name.toUpperCase()}`, ...(choice.also ?? []).map((word) => `/${verb} ${word}`)]) {
					expect([typed, read(typed)]).toEqual([typed, { kind: 'quick', verb, value: choice.value, choice }]);
				}
			}
		}
		expect(read('/language ไทย')).toMatchObject({ verb: 'language', value: 'th' });
		expect(read('/lang -Español')).toMatchObject({ verb: 'language', value: 'es' });
	});

	test('no word stands for two choices or two commands', () => {
		const names = [...verbs, ...verbs.flatMap((verb) => quickSetting(verb).also ?? []), ...Object.keys(QUICK_WORDS), 'settings', 'appearance', 'theme', 'font', 'ui'];
		expect(new Set(names).size).toBe(names.length);
		for (const verb of verbs) {
			const words = quickSetting(verb).choices().flatMap((choice) => [...new Set([choice.name, ...(choice.also ?? [])].map((word) => word.toLowerCase()))]);
			expect([verb, new Set(words).size]).toEqual([verb, words.length]);
		}
	});

	test('a command alone opens the page its setting is on', () => {
		for (const verb of verbs) expect(read(`/${verb}`)).toEqual({ kind: 'open', tab: quickSetting(verb).page });
	});

	test('volumes go from 0 to 100', () => {
		expect(read('/sound 40')).toMatchObject({ verb: 'sound', value: '40', choice: null });
		expect(read('/sound40%')).toMatchObject({ verb: 'sound', value: '40' });
		expect(read('/sound off')).toMatchObject({ verb: 'sound', value: '0' });
		expect(read('/ringtone 0')).toMatchObject({ verb: 'ringtone', value: '0', choice: null });
		for (const wrong of ['/sound 101', '/sound loud', '/ringtone 999', '/sound 4.5', '/density 40']) expect(read(wrong)).toMatchObject({ kind: 'problem', problem: 'quick' });
		expect(complete('/sound 101')).toBe(true);
		expect(complete('/share 7')).toBe(false);
	});

	test('/mute is only ever about your own microphone', () => {
		expect(read('/mute')).toMatchObject({ kind: 'quick', verb: 'mic', value: 'off' });
		expect(read('/unmute')).toMatchObject({ kind: 'quick', verb: 'mic', value: 'on' });
		expect(read('/mute sam')).toMatchObject({ kind: 'problem', verb: 'mic' });
	});

	test('the list shows each command once, then its choices, and marks what runs', () => {
		for (const verb of [...verbs, ...Object.keys(QUICK_WORDS)]) expect(getMatchingCommands(`/${verb}`).filter((command) => command.name === verb)).toHaveLength(1);
		expect(choices('/share -7')).toEqual(['-720p']);
		expect(choices('/ringtone ')).toEqual(['-classic-bell', '-soft-chime', '-pulse', '0', '25', '50', '75', '100']);
		expect(choices('/rail hid')).toEqual(['-hidden']);
		expect(getMatchingCommands('/mute').find((command) => command.name === 'mute')?.runs).toBe(true);
		expect(getMatchingCommands('/density').find((command) => command.name === 'density')?.runs).toBeUndefined();
	});
});

describe('the list while typing', () => {
	test('the names come first, then the choices', () => {
		expect(choices('/app')).toEqual(['appearance']);
		expect(choices('/UI')).toEqual(['ui']);
		expect(choices('/appearance -jo')).toEqual(['-joker']);
		expect(choices('/appearance -mid')).toEqual(['-midnight-violet', '-midnight-blue']);
		expect(choices('/appearance -back')).toEqual(['-background']);
		expect(choices('/appearance -background ')).toHaveLength(BACKGROUNDS.length + 1);
		expect(choices('/appearance ')).toHaveLength(Object.keys(THEMES).length + 9 + 1);
		expect(choices('/font ')).toContain('16');
		for (const input of ['/ui ', '/ui size', '/UI size -']) expect(choices(input)).toEqual(['-small', '-normal', '-big', '-xbig', '-xxbig']);
		expect(choices('/ui size -xx')).toEqual(['-xxbig']);
		expect(choices('/settings ')).not.toContain('admin');
		expect(choices('/appearance -nothing')).toEqual([]);
	});

	test('every choice does something when picked', () => {
		for (const start of ['/settings ', '/appearance ', '/appearance -background ', '/font ', '/ui ', ...verbs.map((verb) => `/${verb} `)]) {
			for (const command of getMatchingCommands(start)) expect([command.name, read(`/${command.name}`)?.kind]).not.toEqual([command.name, 'problem']);
		}
	});

	test('Enter takes a finished line, and a size, as it was typed', () => {
		for (const input of ['/settings', '/appearance', '/appearance ', '/appearance -joker', '/font 16', '/font 1', '/font 99', '/ui size 300%']) expect([input, complete(input)]).toEqual([input, true]);
		for (const input of ['/appearance -jo', '/set', '/ui size -x', '/pay 5']) expect([input, complete(input)]).toEqual([input, false]);
	});
});

describe('in step with the rest of the app', () => {
	test('the backgrounds named here are the ones that come with Wabi', () => {
		const dir = new URL('../effects/built-in/', import.meta.url);
		const built = readdirSync(dir).flatMap((file) => {
			const text = readFileSync(new URL(file, dir), 'utf8');
			const id = /^\tid = '([^']+)'/m.exec(text)?.[1], name = /^\tname = '([^']+)'/m.exec(text)?.[1];
			return id && name ? [{ id, name }] : [];
		});
		const sorted = (list: ReadonlyArray<{ id: string; name: string }>) => [...list].sort((a, b) => a.id.localeCompare(b.id));
		expect(sorted(BACKGROUNDS)).toEqual(sorted(built));
	});

	test('message text is as big as /font says', () => {
		expect(source('../../styles/typography.css')).toContain(`--w-t-chat: 400 calc(${CHAT_TEXT_PX}px * var(--w-fs))`);
	});

	test('the page names are the ones Settings opens', () => {
		for (const page of Object.values(SETTINGS_PAGES)) if (!page.desktopOnly) expect(read(`/settings ${page.id}`)).toEqual({ kind: 'open', tab: page.id });
	});

	test('the composer keeps these commands back before files, edits and the room\'s own commands', () => {
		const composer = source('../components/chat/ChatComposer.svelte');
		const submit = composer.slice(composer.indexOf('async function handleSubmit('));
		const kept = submit.indexOf('readSettingsCommand(typed)');
		// Your own shortcut can stand for a command, so it is filled in before.
		expect(submit.indexOf('expandInputWithChatAlias(messageInput)')).toBeGreaterThan(0);
		expect(kept).toBeGreaterThan(submit.indexOf('expandInputWithChatAlias(messageInput)'));
		for (const later of ['readRoomLine(', 'uploadSelectedFiles()', 'editMessage(', 'sendComposerBatch(']) expect(submit.indexOf(later)).toBeGreaterThan(kept);
	});
});
