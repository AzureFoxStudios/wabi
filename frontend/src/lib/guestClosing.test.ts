import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readGuestClosing } from './guestClosing';

const source = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');
const at = '2026-12-22T10:15:00Z';

describe('the notice a guest gets when the server closes to guests', () => {
	test('the next step follows what the server still takes', () => {
		for (const registration of ['open', 'invite', 'closed']) {
			expect(readGuestClosing({ signOutAt: at, registration })).toEqual({ signOutAt: Date.parse(at), nextStep: `guest_closing.next_${registration}`, canRegister: registration === 'open' });
		}
		expect(readGuestClosing({ signOutAt: at, registration: 'maybe' })?.nextStep).toBe('guest_closing.next_closed');
		expect(readGuestClosing({ signOutAt: at })?.canRegister).toBe(false);
	});

	test('no usable time means no banner; that is also how the server takes a notice back', () => {
		for (const payload of [{ signOutAt: null }, { signOutAt: 'soon' }, {}, null, 'x']) expect(readGuestClosing(payload)).toBeNull();
	});

	test('it is mounted, only listens for guests, and stops listening', () => {
		expect(source('components/MainLayout.svelte')).toContain('<GuestClosingNotice');
		const notice = source('components/GuestClosingNotice.svelte');
		expect(notice).toContain('isGuestAccount($currentUser)');
		expect(notice).toContain("connection.on('guest-access-closing'");
		expect(notice).toContain("connection.off('guest-access-closing'");
		expect(notice).toContain('setGuestStaysUntil(closing?.signOutAt ?? null)');
		expect(source('../routes/+page.svelte')).toContain('if (isTemporaryGuestSession() && !guestStays()) {');
		expect(source('components/Login.svelte')).toContain('takeRegisterRequest()');
	});

	test('the words exist in every language', () => {
		const texts = ['en', 'es', 'th'].map((locale) => JSON.parse(source(`i18n/locales/${locale}.json`)).guest_closing);
		for (const key of ['title', 'next_open', 'next_invite', 'next_closed', 'register', 'dismiss']) {
			expect(new Set(texts.map((entry) => entry[key])).size).toBe(3);
		}
		for (const entry of texts) expect(entry.title).toContain('{time}');
	});
});
