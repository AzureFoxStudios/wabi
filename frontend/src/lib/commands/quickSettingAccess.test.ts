import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';

// These settings are saved in the browser, so this file has a small one.
const kept = new Map<string, string>();
const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, String(value)), removeItem: (key: string) => void kept.delete(key) };
const marks = new Map<string, string>();
const root = { style: { setProperty() {} }, setAttribute: (name: string, value: string) => void marks.set(name, value), removeAttribute: (name: string) => void marks.delete(name) };
Object.assign(globalThis, {
	localStorage: storage,
	document: { documentElement: root, addEventListener() {}, body: null },
	getComputedStyle: () => ({ getPropertyValue: () => '' })
});
if (!('window' in globalThis)) Object.assign(globalThis, { window: Object.assign(new EventTarget(), { localStorage: storage, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { origin: 'http://test.invalid', href: 'http://test.invalid/' } }) });
mock.module('$app/environment', () => ({ browser: true, dev: false, building: false, version: '' }));
(await import('$lib/i18n')).initI18n();

const { isInCall, isMuted } = await import('$lib/callingStateStores');
const done: string[] = [];
let heldByRoom = false;
mock.module('$lib/calling', () => ({
	toggleMute: () => { if (!heldByRoom || !get(isMuted)) isMuted.update((muted) => !muted); },
	clearAudioPerformanceFallbackOverride: () => done.push('guard'),
	applyCurrentAudioProcessingToLocalTrack: async () => void done.push('noise'),
	refreshSpatialAudioRuntime: () => done.push('spatial')
}));
let permission: NotificationPermission = 'granted';
mock.module('$lib/notificationSwitch', () => ({
	notificationsOn: () => storage.getItem('notificationsEnabled') !== 'false' && permission === 'granted',
	switchNotifications: async (on: boolean) => {
		if (on && permission !== 'granted') return { changed: false, message: 'blocked' };
		storage.setItem('notificationsEnabled', String(on));
		return { changed: true, message: 'said by the switch' };
	}
}));

const layoutStates = { navDock: writable('left'), railDensity: writable('full') };
mock.module('$lib/layoutStore', () => ({ layoutStore: { setNavDock: (side: string) => layoutStates.navDock.set(side) } }));
mock.module('$lib/railLayout', () => ({ setRailDensity: (value: string) => { layoutStates.railDensity.set(value); done.push(`rail ${value}`); } }));
mock.module('$lib/layoutStoreStates', () => layoutStates);

const { quickAccess } = await import('./quickSettingAccess');
const { QUICK_SETTINGS, quickSetting } = await import('./quickSettings');
const { readSettingsCommand } = await import('./settingsCommands');
const { runSettingsCommand } = await import('./settingsCommandRun');
const { toasts } = await import('$lib/toast');
type Verb = keyof typeof QUICK_SETTINGS;

const run = (input: string) => runSettingsCommand(readSettingsCommand(input)!);
const said = () => toasts.snapshot().current;

const realVideo = globalThis.HTMLVideoElement;
afterAll(() => { Object.assign(globalThis, { HTMLVideoElement: realVideo }); delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__; });

/** As the app on Windows or Android, or as the one on Linux, where a smaller video would lose its sound. */
function asApp({ sound }: { sound: boolean }): void {
	Object.assign(window, { __TAURI_INTERNALS__: {} });
	Object.assign(globalThis, { HTMLVideoElement: sound ? class { captureStream() {} } : class {} });
}

beforeEach(() => { delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__; kept.clear(); marks.clear(); done.length = 0; toasts.clear(); permission = 'granted'; heldByRoom = false; isInCall.set(true); isMuted.set(false); });

describe('quick settings are saved where Settings saves them', () => {
	test('every choice is kept, and Undo brings back the one before', async () => {
		asApp({ sound: true }); // videos are made smaller only there
		for (const verb of Object.keys(QUICK_SETTINGS) as Verb[]) {
			if (verb === 'language') continue; // It downloads a language pack, which this small browser cannot.
			const access = quickAccess(verb, false);
			for (const choice of quickSetting(verb).choices()) {
				toasts.clear();
				const before = access.read();
				await run(`/${verb} -${choice.name}`);
				expect([verb, access.read()]).toEqual([verb, choice.value]);
				if (before === choice.value) { expect([verb, said()?.onAction]).toEqual([verb, undefined]); continue; }
				toasts.act(said()!.id);
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect([verb, choice.name, access.read()]).toEqual([verb, choice.name, before]);
				await access.write(choice.value);
			}
		}
	});

	test('the names in this browser are the ones the Settings pages use', async () => {
		await run('/sound 40');
		await run('/ringtone 25');
		await run('/ringtone -pulse');
		await run('/mentions -only-me');
		await run('/previews -on');
		expect(Object.fromEntries(kept)).toMatchObject({ notificationVolume: '0.4', callRingtoneVolume: '0.25', callRingtoneMode: 'pulse', suppressEveryoneHereMentions: 'true', suppressRoleMentions: 'true', notificationPreviewEnabled: 'true' });
	});

	test('less motion also sets the mark the newer surfaces read', async () => {
		await run('/motion -reduced');
		expect(marks.get('data-motion')).toBe('reduce');
		await run('/motion -full');
		expect(marks.has('data-motion')).toBe(false);
	});

	test('a running call hears about it', async () => {
		await run('/noise -strong');
		await run('/spatial -on');
		await run('/rail -icons');
		expect(done).toEqual(['guard', 'noise', 'spatial', 'rail icons-only']);
	});
});

describe('what cannot be done is said, with nothing to undo', () => {
	test('smaller videos in a browser, and in an app where they would lose their sound', async () => {
		await run('/compress -off');
		expect(said()).toMatchObject({ message: 'Only in the app. In a browser, large videos go out as they are.', tone: 'warning', onAction: undefined });
		toasts.clear();
		asApp({ sound: false });
		await run('/compress -on');
		expect(said()).toMatchObject({ message: 'Not in this app: a video made smaller would lose its sound. It goes out as it is.', tone: 'warning' });
		expect(kept.size).toBe(0);
	});

	test('the microphone outside a call, and one that the room keeps off', async () => {
		isInCall.set(false);
		await run('/mute');
		expect(get(isMuted)).toBe(false);
		expect(said()).toMatchObject({ tone: 'warning', onAction: undefined });
		toasts.clear();
		isInCall.set(true);
		isMuted.set(true);
		heldByRoom = true;
		await run('/unmute');
		expect(get(isMuted)).toBe(true);
		expect(said()).toBeNull();
	});

	test('notifications the browser blocks', async () => {
		permission = 'denied';
		await run('/notifications -on');
		expect(said()).toMatchObject({ message: 'blocked', tone: 'warning', onAction: undefined });
		permission = 'granted';
		toasts.clear();
		await run('/notifications -off');
		expect(said()?.message).toBe('said by the switch');
	});
});
