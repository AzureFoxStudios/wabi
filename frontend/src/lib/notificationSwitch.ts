/**
 * Notifications on this device, on or off: the switch on Settings › Notifications and the
 * /notifications command. Turning them on may ask the browser's permission, so it has to follow
 * a press or a key.
 */
import { get } from 'svelte/store';
import { brandName } from './branding';
import { _ } from './i18n';
import { areNotificationsEnabled } from './notificationSettings';
import { requestNotificationPermission } from './notifications';
import { setPushOptOut, subscribeWebPush, unsubscribeWebPush } from './pwa/pushClient';
import { pushFailureMessage } from './pwa/pushDiagnostics';
import { isTauriRuntime } from './tauri-platform';

/** What was chosen and what the browser really allows, together. */
export function notificationsOn(): boolean {
	return areNotificationsEnabled() && (isTauriRuntime() || ('Notification' in window && Notification.permission === 'granted'));
}

/** `changed` is false when the browser refused; an earlier choice is then left as it was. */
export async function switchNotifications(on: boolean): Promise<{ changed: boolean; message: string }> {
	const t = get(_);
	if (!on) {
		localStorage.setItem('notificationsEnabled', 'false');
		let told = true;
		// Opting out also ends background push, so the server stops sending to this device.
		if (!isTauriRuntime()) {
			setPushOptOut(true);
			// Only with a worker at work: waiting for one that never comes would never end.
			if ('serviceWorker' in navigator && (await navigator.serviceWorker.getRegistration())?.active) told = await unsubscribeWebPush();
		}
		return { changed: true, message: told ? t('notif.off_device') : t('notif.off_unconfirmed', { values: { brand: brandName } }) };
	}
	if (!isTauriRuntime() && !('Notification' in window)) return { changed: false, message: t('notif.no_browser_support') };
	const permission = await requestNotificationPermission();
	if (permission !== 'granted') return { changed: false, message: t(permission === 'denied' ? 'notif.blocked' : 'notif.not_allowed') };
	localStorage.setItem('notificationsEnabled', 'true');
	if (isTauriRuntime()) return { changed: true, message: t('notif.on_device') };
	setPushOptOut(false);
	const sub = await subscribeWebPush();
	return {
		changed: true,
		message: sub.ok ? t('notif.on_device') : t('notif.on_while_open', { values: { brand: brandName, reason: pushFailureMessage('reason' in sub ? sub.reason : 'failed') } })
	};
}
