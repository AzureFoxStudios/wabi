import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { User } from '$lib/socket';

mock.module('$lib/peopleTracker', () => ({ isTrackedPersonStatusAlertsEnabled: () => false, rememberPeople: () => {}, toggleTrackedPersonStatusAlerts: () => {} }));
mock.module('$lib/payments/paymentLaunch', () => ({ queueConversationPaymentLaunch: () => {} }));
mock.module('$lib/localNicknames', () => ({ getUserIdentityKey: () => '' }));
mock.module('$lib/calling', () => ({ startCall: () => {} }));
const { peopleScopeNoteKey } = await import('./userListHelpers');

describe('the People panel says why a guest sees few people', () => {
	test('only a guest gets the line', () => {
		expect(peopleScopeNoteKey({ isRegistered: false } as User)).toBe('ulist.guest_scope_note');
		expect(peopleScopeNoteKey({ isRegistered: true } as User)).toBeNull();
		expect(peopleScopeNoteKey({ isRegistered: false, isBot: true } as User)).toBeNull();
		expect(peopleScopeNoteKey(null)).toBeNull();
	});

	test('in every language', () => {
		for (const locale of ['en', 'es', 'th']) {
			const texts = JSON.parse(readFileSync(join(import.meta.dir, `../i18n/locales/${locale}.json`), 'utf8'));
			expect(texts.ulist.guest_scope_note.length).toBeGreaterThan(10);
		}
		expect(readFileSync(join(import.meta.dir, 'UserListTabImpl.svelte'), 'utf8')).toContain('peopleScopeNoteKey($currentUser)');
	});
});
