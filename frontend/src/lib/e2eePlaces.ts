import { get } from 'svelte/store';
import { _ } from './i18n';
import { e2eeClientRealmKey, listMyE2eeDevices } from './e2ee';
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

/** A device that just got one of the account's last places says so, once: the next one may get none. */
export async function sayPlaceOnce(deviceId: string): Promise<void> {
	const realm = e2eeClientRealmKey(), told = `wabi:e2ee-place-told:v1:${realm}`;
	try { if (localStorage.getItem(told) === deviceId) return; } catch { return; } // nowhere to write it down: it would come again and again
	const place = (await listMyE2eeDevices()).length;
	if (e2eeClientRealmKey() !== realm) return;
	try {
		if (localStorage.getItem(told) === deviceId) return;
		localStorage.setItem(told, deviceId);
	} catch { return; }
	if (place < LAST_PLACES) return;
	toast(get(_)(place < MAX_DEVICES ? 'device_keys.place_near_end' : 'device_keys.place_last', { values: { place, count: MAX_DEVICES } }), {
		action: get(_)('device_keys.see_devices'), onAction: openDeviceList, timeout: 15_000
	});
}
