import { beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

const kept = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) } });
if (!('window' in globalThis)) Object.assign(globalThis, { window: globalThis });
Object.assign(globalThis, { document: { documentElement: { lang: '', setAttribute() {} } } });
let permission: NotificationPermission = 'granted';
Object.assign(window, { Notification: { get permission() { return permission; } } });
let worker: { active: boolean } | undefined;
Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { getRegistration: async () => worker } });

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false, version: '' }));
mock.module('$lib/tauri-platform', () => ({ isTauriRuntime: () => false }));
mock.module('$lib/notifications', () => ({ requestNotificationPermission: async () => permission }));
const calls: string[] = [];
let told = true;
mock.module('$lib/pwa/pushClient', () => ({
	setPushOptOut: (out: boolean) => calls.push(`opt-out ${out}`),
	subscribeWebPush: async () => { calls.push('subscribe'); return { ok: true, endpoint: '' }; },
	unsubscribeWebPush: async () => { calls.push('unsubscribe'); return told; }
}));
const { _, initI18n } = await import('$lib/i18n');
initI18n();
const { notificationsOn, switchNotifications } = await import('./notificationSwitch');

beforeEach(() => { kept.clear(); calls.length = 0; permission = 'granted'; worker = { active: true }; told = true; });

test('off also ends background push, and says when the server could not be told', async () => {
	expect(await switchNotifications(false)).toMatchObject({ changed: true, message: get(_)('notif.off_device') });
	expect(calls).toEqual(['opt-out true', 'unsubscribe']);
	expect(notificationsOn()).toBe(false);
	told = false;
	expect((await switchNotifications(false)).message).not.toBe(get(_)('notif.off_device'));
});

test('off does not wait for a worker that is not there', async () => {
	worker = undefined;
	expect((await switchNotifications(false)).changed).toBe(true);
	expect(calls).toEqual(['opt-out true']);
});

test('a blocked browser leaves the earlier choice as it was', async () => {
	kept.set('notificationsEnabled', 'false');
	permission = 'denied';
	expect(await switchNotifications(true)).toMatchObject({ changed: false, message: get(_)('notif.blocked') });
	expect(kept.get('notificationsEnabled')).toBe('false');
	permission = 'granted';
	expect((await switchNotifications(true)).changed).toBe(true);
	expect(calls).toEqual(['opt-out false', 'subscribe']);
	expect(notificationsOn()).toBe(true);
});
