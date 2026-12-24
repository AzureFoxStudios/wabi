import { describe, expect, test } from 'bun:test';
import { TAILCAT_REASON_KEYS, tailcatKeyAccess } from './tailcatKeyAccess';

const reasons = ['guest', 'bot', 'no_account', 'banned', 'inactive'] as const;

describe('what the admin key list says about a device', () => {
	test('an allowed key whose account may not use private access is not accepted', () => {
		for (const reason of reasons) {
			expect(tailcatKeyAccess({ allowed: true, ownerAccess: reason })).toEqual({ state: 'not_accepted', reason });
		}
	});
	test('a blocked key stays blocked and still says why its account is out', () => {
		for (const reason of reasons) {
			expect(tailcatKeyAccess({ allowed: false, ownerAccess: reason })).toEqual({ state: 'blocked', reason });
		}
		expect(tailcatKeyAccess({ allowed: false, ownerAccess: 'member' })).toEqual({ state: 'blocked', reason: null });
	});
	test('an account state nobody could read, or this client does not know, is unknown and never allowed', () => {
		for (const ownerAccess of ['unknown', 'some-future-value', '', 'constructor']) {
			expect(tailcatKeyAccess({ allowed: true, ownerAccess })).toEqual({ state: 'unknown', reason: null });
		}
	});
	test('a member, or an older server that does not say, is allowed', () => {
		expect(tailcatKeyAccess({ allowed: true, ownerAccess: 'member' })).toEqual({ state: 'allowed', reason: null });
		expect(tailcatKeyAccess({ allowed: true })).toEqual({ state: 'allowed', reason: null });
	});
	test('every sentence exists in every language', async () => {
		const en = (await import('$lib/i18n/locales/en.json')).default as any;
		for (const code of ['en', 'es', 'th']) {
			const locale = (await import(`../../i18n/locales/${code}.json`)).default as any;
			for (const key of [...Object.values(TAILCAT_REASON_KEYS), 'tailcat.owner_check_failed', 'tailcat.access_unknown', 'tailcat.not_accepted']) {
				const name = key.split('.')[1];
				expect(locale.tailcat[name]).toBeTruthy();
				if (code !== 'en') expect(locale.tailcat[name]).not.toBe(en.tailcat[name]);
			}
		}
	});
});
