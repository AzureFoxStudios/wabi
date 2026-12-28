import { expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
const { normalizeServerUrl } = await import('./serverUrl');

test('an address typed without http:// or https:// gets the one that can work there', () => {
	for (const [typed, address] of [
		['chat.wabi-test.org', 'https://chat.wabi-test.org'],
		['chat.wabi-test.org:8443', 'https://chat.wabi-test.org:8443'],
		['chat.wabi-test.org/wabi/', 'https://chat.wabi-test.org/wabi'],
		['192.168.1.20:3001', 'http://192.168.1.20:3001'],
		['100.64.0.7:8088', 'http://100.64.0.7:8088'],
		['203.0.113.5:3001', 'http://203.0.113.5:3001'],
		['[fd00::2]:3001', 'http://[fd00::2]:3001'],
		['localhost:3001', 'http://localhost:3001'],
		['homeserver:3001', 'http://homeserver:3001'],
		['wabi.local', 'http://wabi.local'],
		['10.example.org', 'https://10.example.org']
	]) expect(normalizeServerUrl(typed)).toBe(address);
});

test('a scheme that was typed always counts', () => {
	expect(normalizeServerUrl('http://chat.wabi-test.org')).toBe('http://chat.wabi-test.org');
	expect(normalizeServerUrl('https://192.168.1.20:3001/')).toBe('https://192.168.1.20:3001');
	expect(normalizeServerUrl(' ')).toBeNull();
});
