import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { currentTheme, themeStore } from '$lib/theme/themeStore';
import { toasts } from '$lib/toast';
import { readSettingsCommand } from './settingsCommands';
import { runSettingsCommand } from './settingsCommandRun';

(await import('$lib/i18n')).initI18n();
const run = (input: string) => runSettingsCommand(readSettingsCommand(input)!);
const undo = () => toasts.act(toasts.snapshot().current!.id);
const realWindow = globalThis.window;

beforeEach(() => { themeStore.reset(); toasts.clear(); });
afterEach(() => { toasts.clear(); globalThis.window = realWindow; });

describe('running a settings command', () => {
	test('a theme goes on, and Undo brings back the one before, a custom one included', async () => {
		themeStore.setCustomTheme({ colors: { accent: '#123456' } });
		await run('/appearance -joker');
		expect(get(themeStore)).toMatchObject({ themeId: 'joker', customTheme: null });
		expect(get(currentTheme).ambient?.effect).toBe('joker');
		undo();
		expect(get(themeStore)).toMatchObject({ themeId: 'custom', customTheme: { colors: { accent: '#123456' } } });
	});

	test('the theme already on is left alone, with nothing to undo', async () => {
		await run('/appearance -joker');
		toasts.clear();
		await run('/appearance -JOKER');
		expect(toasts.snapshot().current?.onAction).toBeUndefined();
	});

	test('a moving background changes only the background, on the theme that is on', async () => {
		themeStore.setThemeId('forest');
		await run('/appearance -background joker');
		expect(get(themeStore)).toMatchObject({ themeId: 'forest', themeAmbient: { effect: 'joker', themeId: 'forest', globalOverride: false } });
		expect(get(currentTheme).ambient?.effect).toBe('joker');
		undo();
		expect(get(themeStore).themeAmbient).toBeNull();
		expect(get(currentTheme).ambient?.effect).toBe('fireflies');
		await run('/appearance -background none');
		expect(get(currentTheme).ambient).toBeUndefined();
	});

	test('Settings opens on the page asked for; a window without Settings says so', async () => {
		const asked: unknown[] = [];
		const target = new EventTarget();
		globalThis.window = target as unknown as Window & typeof globalThis;
		await run('/appearance');
		expect(toasts.snapshot().current?.tone).toBe('warning');
		toasts.clear();
		target.addEventListener('wabi:open-settings', (event) => { event.preventDefault(); asked.push((event as CustomEvent).detail.tab); });
		await run('/settings');
		await run('/appearance');
		await run('/settings audio');
		expect(asked).toEqual([undefined, 'appearance', 'audio']);
		expect(toasts.snapshot().current).toBeNull();
	});

	test('a line that cannot be carried out changes nothing', async () => {
		const before = get(themeStore);
		for (const input of ['/appearance -jokr', '/font 99', '/ui size giant', '/settings nowhere']) {
			toasts.clear();
			await run(input);
			expect(toasts.snapshot().current).toMatchObject({ tone: 'warning', onAction: undefined });
		}
		expect(get(themeStore)).toBe(before);
	});
});
