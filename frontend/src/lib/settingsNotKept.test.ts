import { beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
const marks = new Map<string, string>();
const refuse = () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); };
const shelf = new Map<string, string>();
const storage = { getItem: (key: string) => shelf.get(key) ?? null, setItem: refuse as (key: string, value: string) => void, removeItem: (key: string) => void shelf.delete(key) };
Object.assign(globalThis, {
	localStorage: storage,
	getComputedStyle: () => ({ getPropertyValue: () => '' }),
	document: { documentElement: {
		style: { setProperty: (name: string, value: string) => void marks.set(name, value) },
		setAttribute: (name: string, value: string) => void marks.set(name, value),
		removeAttribute: (name: string) => void marks.delete(name)
	} }
});
const access = await import('./accessibility');
const motion = await import('./animationPass');

beforeEach(() => { storage.getItem = (key) => shelf.get(key) ?? null; storage.setItem = refuse; });

test('a browser that keeps nothing still does what an accessibility switch says', () => {
	access.updateAccessibilitySettings({ clickableSendEnabled: false });
	access.updateAccessibilitySettings({ roleColorMode: 'dot' });
	expect([marks.get('data-clickable-send'), marks.get('data-role-color-mode')]).toEqual(['false', 'dot']);
	// The page of the settings opens again, and a new theme puts the look on again: both ask here.
	expect(access.getStoredAccessibilitySettings()).toMatchObject({ clickableSendEnabled: false, roleColorMode: 'dot' });
	storage.setItem = (key, value) => void shelf.set(key, value);
	access.updateAccessibilitySettings({ reducedMotion: true });
	expect(JSON.parse(shelf.get('accessibilitySettings')!)).toMatchObject({ clickableSendEnabled: false, reducedMotion: true });
	shelf.clear();
	expect(access.getStoredAccessibilitySettings().clickableSendEnabled).toBe(true);
});

test('motion polish too, and the second switch does not undo the first', () => {
	motion.updateAnimationPassSettings({ enabled: false });
	motion.updateAnimationPassSettings({ preset: 'fade' });
	expect([marks.get('data-animation-pass'), marks.get('data-animation-preset')]).toEqual(['off', 'fade']);
	expect(get(motion.animationPassStore)).toMatchObject({ enabled: false, preset: 'fade' });
});

test('one that may not even be read starts with the usual look', () => {
	storage.setItem = (key, value) => void shelf.set(key, value);
	access.updateAccessibilitySettings({});
	storage.getItem = refuse;
	expect(access.getStoredAccessibilitySettings()).toMatchObject({ interfaceScale: 1, clickableSendEnabled: true });
});
