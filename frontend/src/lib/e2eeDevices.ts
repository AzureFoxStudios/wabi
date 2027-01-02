/**
 * Words for telling device keys apart. Free of browser and crypto imports so the settings list
 * and tests can use it directly.
 *
 * A device key belongs to one browser profile or installed app, not to a network: changing
 * Wi-Fi, a hotspot or an IP address never makes a new one. Clearing site data, a private window,
 * another browser, another address for the same server, or the desktop app each do.
 */

import type { Translate } from '$lib/i18n/translate';

/** "Firefox on Windows", "Wabi app on Linux": the default name of a new key. */
export function describeDevice(userAgent: string, platform: string, desktopApp: boolean): string {
	const ua = userAgent || '';
	const os = /Android/i.test(ua) ? 'Android'
		: /iPhone|iPad|iPod/i.test(ua) ? 'iOS'
		: /Windows/i.test(ua) || /^Win/i.test(platform) ? 'Windows'
		: /Mac OS X|Macintosh/i.test(ua) || /^Mac/i.test(platform) ? 'macOS'
		: /CrOS/i.test(ua) ? 'ChromeOS'
		: /Linux/i.test(ua) || /Linux/i.test(platform) ? 'Linux'
		: '';
	const app = desktopApp ? 'Wabi app'
		: /Edg\//.test(ua) ? 'Edge'
		: /OPR\/|Opera/.test(ua) ? 'Opera'
		: /Firefox\//.test(ua) ? 'Firefox'
		: /Chrome\//.test(ua) ? 'Chrome'
		: /Safari\//.test(ua) ? 'Safari'
		: 'Browser';
	return os ? `${app} on ${os}` : app;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** "today", "yesterday", "12 days ago", or the date once it is more than two months back. */
export function lastSeenWords(iso: string | null | undefined, now = Date.now(), t?: Translate): string {
	const at = Date.parse(String(iso || ''));
	if (!Number.isFinite(at)) return t?.('device_keys.unknown') ?? 'unknown';
	const days = Math.floor((now - at) / DAY_MS);
	if (days <= 0) return t?.('device_keys.today') ?? 'today';
	if (days === 1) return t?.('device_keys.yesterday') ?? 'yesterday';
	if (days <= 60) return t?.('device_keys.days_ago', { values: { count: days } }) ?? `${days} days ago`;
	return new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** As many keys as one account may have at once (`MAX_DEVICES_PER_USER` on the server). */
export const MAX_DEVICES = 8;

export const STALE_AFTER_DAYS = 30;

/** Keys other than this device's that have not opened Wabi in `STALE_AFTER_DAYS`. */
export function staleDevices<T extends { current: boolean; lastSeenAt: string }>(devices: readonly T[], now = Date.now()): T[] {
	return devices.filter((device) => {
		if (device.current) return false;
		const at = Date.parse(device.lastSeenAt);
		return Number.isFinite(at) && now - at > STALE_AFTER_DAYS * DAY_MS;
	});
}
