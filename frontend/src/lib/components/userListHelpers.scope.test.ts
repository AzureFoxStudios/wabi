import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { User } from '$lib/socket';

mock.module('$lib/peopleTracker', () => ({ isTrackedPersonStatusAlertsEnabled: () => false, rememberPeople: () => {}, toggleTrackedPersonStatusAlerts: () => {} }));
mock.module('$lib/payments/paymentLaunch', () => ({ queueConversationPaymentLaunch: () => {} }));
mock.module('$lib/localNicknames', () => ({ getUserIdentityKey: (user: User) => user.id }));
const rung: unknown[][] = [];
mock.module('$lib/calling', () => ({ startCall: async (...what: unknown[]) => { rung.push(what); } }));
const { callMenuPerson, peopleScopeNoteKey } = await import('./userListHelpers');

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
	});
});

describe('the menu of a person', () => {
	const mira = { id: 'user-4', dbUserId: 4, username: 'Mira' } as User;
	const tim = { id: 'user-1', dbUserId: 1, username: 'Tim' } as User;

	test('a call rings the one it was opened for, although it has closed by then', async () => {
		const line = {};
		const ring = async (opened: User | null, socket: unknown) => {
			let person = opened;
			await callMenuPerson(() => person, () => { person = null; }, socket, tim, true);
			return person;
		};
		expect(await ring(mira, line)).toBeNull();
		expect(rung).toEqual([[line, 'user-4', true, { scope: 'dm', displayName: 'Mira' }]]);
		// Nobody rings themselves, nor anybody without a line. The menu closes all the same.
		for (const [opened, socket] of [[tim, line], [mira, null], [null, line]] as const) expect(await ring(opened, socket)).toBeNull();
		expect(rung).toHaveLength(1);
	});

	test('the list asks whether this account may ask for money before the menu needs to know', () => {
		const list = readFileSync(join(import.meta.dir, 'UserListTabImpl.svelte'), 'utf8');
		expect(list).toContain('on:pointerenter={askAboutPayments} on:focusin={askAboutPayments}');
		expect(list).toMatch(/offersPayment = \$paymentAccessStore\.canCreate;\s*askAboutPayments\(\);/);
		expect(list).toContain('paymentsWork: offersPayment,');
	});
});
