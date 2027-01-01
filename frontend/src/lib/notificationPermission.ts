import { browser } from '$app/environment';
import { isTauriRuntime } from '$lib/tauri-platform';

/**
 * Asks whether this device may show notifications. In a file of its own, because the sign-in page
 * asks, too: what shows them, and reads the messages for it, comes with the app.
 */
export async function requestNotificationPermission(): Promise<NotificationPermission> {
	if (!browser) return 'denied';

	if (isTauriRuntime()) {
		const { requestTauriNotificationPermission } = await import('$lib/tauri-notifications');
		const granted = await requestTauriNotificationPermission();
		return granted ? 'granted' : 'denied';
	}

	if (!('Notification' in window)) return 'denied';
	if (Notification.permission === 'granted') return 'granted';
	return Notification.requestPermission();
}
