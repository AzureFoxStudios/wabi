import { describe, expect, test } from 'bun:test';
import { badgeIsLoud, badgeStatus, HICCUP_MS, isHomeAddress } from './connectionBadgeStatus';

describe('the connection badge', () => {
	test('only a plain address of a network at home is a home address', () => {
		for (const home of ['http://192.168.1.25:43129', 'http://10.0.0.7:3001', 'http://172.16.4.2', 'http://172.31.0.9/']) expect(isHomeAddress(home)).toBe(true);
		// This computer, the internet, a tunnel's range, https, and names that only look like it.
		for (const other of ['http://127.0.0.1:43129', 'http://localhost:3001', 'https://wabi.example', 'https://192.168.1.25', 'http://100.87.1.2:3001', 'http://172.32.0.1', 'http://192.168.1.25.example.com', '']) expect(isHomeAddress(other)).toBe(false);
	});

	test('a connected socket reads Online even when the browser claims to be offline', () => {
		expect(badgeStatus('connected', false, false)).toBe('online');
	});

	test('"Work offline" stops applying once the socket connects', () => {
		expect(badgeStatus('disconnected', true, true)).toBe('offline');
		expect(badgeStatus('connected', true, true)).toBe('online');
	});

	test('without a connection, the browser being offline wins over the socket state', () => {
		for (const state of ['connecting', 'reconnecting', 'failed', 'disconnected'] as const) {
			expect(badgeStatus(state, false, false)).toBe('offline');
		}
	});

	test('with the browser online, the socket state is shown', () => {
		expect(badgeStatus('connecting', true, false)).toBe('connecting');
		expect(badgeStatus('reconnecting', true, false)).toBe('reconnecting');
		expect(badgeStatus('failed', true, false)).toBe('unreachable');
		expect(badgeStatus('disconnected', true, false)).toBe('idle');
	});
});

describe('the red line and label', () => {
	test('no network and an unreachable server are loud at once', () => {
		expect(badgeIsLoud('offline', false, false, 0)).toBe(true);
		expect(badgeIsLoud('unreachable', false, false, 0)).toBe(true);
	});

	test('a lost connection gets a moment first, then stays loud until it is back', () => {
		expect(badgeIsLoud('reconnecting', false, true, HICCUP_MS - 1)).toBe(false);
		expect(badgeIsLoud('reconnecting', false, true, HICCUP_MS)).toBe(true);
		expect(badgeIsLoud('connecting', true, true, 0)).toBe(true);
		expect(badgeIsLoud('online', true, true, 0)).toBe(false);
	});

	test('signing in and a slow first connection are not a loss', () => {
		expect(badgeIsLoud('idle', true, true, HICCUP_MS)).toBe(false);
		expect(badgeIsLoud('connecting', false, false, HICCUP_MS * 5)).toBe(false);
	});

	test('it says so and never takes a click', async () => {
		const source = await Bun.file(new URL('./ConnectionBadge.svelte', import.meta.url)).text();
		expect(source).toContain('{#if loud}<div class="offline-line" aria-hidden="true"></div>{/if}');
		for (const rule of ['.offline-line {', '.badge-region {']) {
			const css = source.slice(source.indexOf(rule));
			expect(css.slice(0, css.indexOf('}'))).toContain('pointer-events: none');
		}
		expect(source).toContain('clearTimeout(hiccup);\n\t\tunsubSocket');
	});
});
