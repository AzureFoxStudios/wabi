import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { DEFAULT_DEPARTURE, GRACE_CHOICES, departureBody, departureQuery } from './guestDeparture';

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('what happens to guests who are inside when guest access closes', () => {
	test('signing out now is preselected', () => {
		expect(DEFAULT_DEPARTURE).toEqual({ mode: 'sign_out_now' });
		expect(GRACE_CHOICES).toEqual([5, 15, 30, 60]);
	});

	test('the choice is sent exactly, as a query for the join setting and as a body for raid mode', () => {
		expect(departureBody({ mode: 'notice', graceMinutes: 30 })).toEqual({ mode: 'notice', graceMinutes: 30 });
		expect(departureBody({ mode: 'sign_out_now' })).toEqual({ mode: 'sign_out_now' });
		expect(departureQuery({ mode: 'notice', graceMinutes: 15 })).toBe('?guestDeparture=notice&graceMinutes=15');
		expect(departureQuery({ mode: 'sign_out_now' })).toBe('?guestDeparture=sign_out_now');
	});

	test('both screens ask before they close guest access', () => {
		const tab = source('./AdminSettingsTab.svelte');
		expect(tab).toContain('if (closesGuestAccess(policy, next)) pendingClose = next;');
		expect(tab).toContain('<GuestDepartureChoice');
		const raid = source('../admin/RaidModePanel.svelte');
		expect(raid).toContain('<GuestDepartureChoice');
		expect(raid).toContain('guestDeparture: departureBody(departure)');
	});

	test('the words exist in every language', () => {
		const texts = Object.fromEntries(['en', 'es', 'th'].map((locale) => [locale, JSON.parse(source(`../../i18n/locales/${locale}.json`)).ast]));
		for (const key of ['departure_label', 'departure_now', 'departure_notice', 'departure_minutes', 'departure_minutes_label', 'departure_confirm', 'policy_saved_guests_notice']) {
			expect(texts.en[key]).toBeTruthy();
			for (const locale of ['es', 'th']) expect(texts[locale][key]).not.toBe(texts.en[key]);
		}
	});
});
