import { expect, test } from 'bun:test';
import { describeDevice, lastSeenWords, staleDevices } from './e2eeDevices';

test('a new key is named for the browser and system it lives in', () => {
	expect(describeDevice('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', 'Linux x86_64', false)).toBe('Firefox on Linux');
	expect(describeDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36 Edg/140.0', 'Win32', false)).toBe('Edge on Windows');
	expect(describeDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1', 'iPhone', false)).toBe('Safari on iOS');
	expect(describeDevice('Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15', 'MacIntel', true)).toBe('Wabi app on macOS');
	expect(describeDevice('', '', false)).toBe('Browser');
});

test('last seen reads as a plain distance', () => {
	const now = Date.parse('2026-12-04T12:00:00Z');
	expect(lastSeenWords('2026-12-04T08:00:00Z', now)).toBe('today');
	expect(lastSeenWords('2026-12-03T08:00:00Z', now)).toBe('yesterday');
	expect(lastSeenWords('2026-11-20T12:00:00Z', now)).toBe('14 days ago');
	expect(lastSeenWords('', now)).toBe('unknown');
});

test('stale keys never include this device or one seen recently', () => {
	const now = Date.parse('2026-12-04T12:00:00Z');
	const devices = [
		{ deviceId: 'here', current: true, lastSeenAt: '2026-01-01T00:00:00Z' },
		{ deviceId: 'old', current: false, lastSeenAt: '2026-10-01T00:00:00Z' },
		{ deviceId: 'recent', current: false, lastSeenAt: '2026-12-01T00:00:00Z' },
		{ deviceId: 'undated', current: false, lastSeenAt: '' },
	];
	expect(staleDevices(devices, now).map((device) => device.deviceId)).toEqual(['old']);
});
