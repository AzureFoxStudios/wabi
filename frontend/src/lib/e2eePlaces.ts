import { get } from 'svelte/store';
import { _ } from './i18n';
import { onAuthSessionCleared } from './authSession';
import { MAX_DEVICES } from './e2eeDevices';
import { toast } from './toast';

/** Settings at the list of this account's device keys. A chat in a window of its own has no Settings to open. */
export function openDeviceList(): void {
	// 'server' is the old name of the part "This device" in Privacy & security.
	const asked = new CustomEvent('wabi:open-settings', { detail: { tab: 'server' }, cancelable: true });
	window.dispatchEvent(asked);
	if (!asked.defaultPrevented) toast(get(_)('device_keys.other_window'), { tone: 'warning' });
}

/** From this place on a new device hears how many are left. */
const LAST_PLACES = MAX_DEVICES - 1;

/** A device that just got one of the account's last places says so, once: the next one may get none. `realm`: the account and server it got it from. */
export async function sayPlaceOnce(deviceId: string, realm: string, now: { realm: () => string; devices: () => Promise<{ deviceId: string }[]> }): Promise<void> {
	const gone = () => { try { return now.realm() !== realm; } catch { return true; } }; // signed out
	if (gone()) return;
	const told = `wabi:e2ee-place-told:v1:${realm}`;
	// Written down before the list is asked for, so a second tab stays quiet.
	try {
		if (localStorage.getItem(told) === deviceId) return;
		localStorage.setItem(told, deviceId);
	} catch { return; } // nowhere to write it down: it would come again and again
	let place = 0;
	try {
		const devices = await now.devices();
		if (devices.some((device) => device.deviceId === deviceId)) place = devices.length;
	} catch { /* no answer: the next start asks again */ }
	if (!place || gone()) {
		try { localStorage.removeItem(told); } catch { /* then it stays quiet */ }
		return;
	}
	if (place < LAST_PLACES) return;
	const shown = toast(get(_)(place < MAX_DEVICES ? 'device_keys.place_near_end' : 'device_keys.place_last', { values: { place, count: MAX_DEVICES } }), {
		action: get(_)('device_keys.see_devices'), onAction: openDeviceList, timeout: 15_000
	});
	// It is about this account, so it goes when somebody signs out.
	const stop = onAuthSessionCleared(() => { stop(); shown.dismiss(); });
}
