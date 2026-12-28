import { describe, expect, test } from 'bun:test';
import { badgeIsLoud, badgeStatus, HICCUP_MS } from './connectionBadgeStatus';

describe('the connection badge', () => {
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
