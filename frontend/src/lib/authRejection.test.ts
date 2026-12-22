import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { authRejectionOutcome } from './authRejection';

describe('the server refused this session', () => {
	test('a guest goes back to the sign-in page even though the dead access token is still stored', () => {
		expect(authRejectionOutcome({ refreshed: false, replaced: false, hasAccessToken: true, hasRefreshToken: false, temporaryGuest: true })).toBe('guest_ended');
		expect(authRejectionOutcome({ refreshed: false, replaced: false, hasAccessToken: false, hasRefreshToken: false, temporaryGuest: true })).toBe('guest_ended');
	});

	test('a member whose token was renewed carries on quietly', () => {
		expect(authRejectionOutcome({ refreshed: true, replaced: true, hasAccessToken: true, hasRefreshToken: true, temporaryGuest: false })).toBe('reconnect');
		// A guest who made an account during the visit holds a refresh token and is a member now.
		expect(authRejectionOutcome({ refreshed: true, replaced: true, hasAccessToken: true, hasRefreshToken: true, temporaryGuest: true })).toBe('reconnect');
	});

	test('a member is never thrown out while a session may still be good', () => {
		// The refresh did not get through (no network, server restarting): both tokens are kept.
		expect(authRejectionOutcome({ refreshed: false, replaced: false, hasAccessToken: true, hasRefreshToken: true, temporaryGuest: false })).toBe('retry');
		expect(authRejectionOutcome({ refreshed: false, replaced: false, hasAccessToken: true, hasRefreshToken: true, temporaryGuest: true })).toBe('retry');
		expect(authRejectionOutcome({ refreshed: false, replaced: false, hasAccessToken: true, hasRefreshToken: false, temporaryGuest: false })).toBe('keep');
	});

	test('a member who just changed their password connects again with the new token', () => {
		// The old refresh token is refused, but the new pair is already stored.
		expect(authRejectionOutcome({ refreshed: false, replaced: true, hasAccessToken: true, hasRefreshToken: true, temporaryGuest: false })).toBe('reconnect');
	});

	test('a member whose refresh the server refused has no tokens left and signs in again', () => {
		expect(authRejectionOutcome({ refreshed: false, replaced: false, hasAccessToken: false, hasRefreshToken: false, temporaryGuest: false })).toBe('session_expired');
	});

	test('the socket asks this rule, and the page ends the visit with a sentence on the sign-in page', () => {
		const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
		expect(read('./socketConnectionCore.ts')).toContain('authRejectionOutcome({');
		// A live member's own disconnect lands on 'disconnected', which cannot reconnect by itself.
		expect(read('./socketConnectionCore.ts')).toContain("if (this.state === 'disconnected') this.transition('connecting');\n\t\t\t\tif (this.canTransition('reconnecting')) this.scheduleReconnect();");
		const page = read('../routes/+page.svelte');
		expect(page).toContain("errorType !== 'guest_ended'");
		expect(page).toContain("'login.guest_visit_ended'");
		expect(page.match(/<Login on:login=\{handleLogin\} notice=\{loginNotice\} \/>/g)).toHaveLength(2);
	});
});
