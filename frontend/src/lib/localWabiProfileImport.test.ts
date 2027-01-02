import { expect, mock, test } from 'bun:test';
import { writable } from 'svelte/store';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';

mock.module('./branding', () => ({ brandName: 'Wabi' }));
mock.module('./socket', () => ({ currentUser: writable(null) }));
mock.module('./profileSave', () => ({ saveProfilePatch: async () => {} }));
mock.module('./localWabiAccounts', () => ({ getLocalWabiAccountByKey: () => null, getLocalWabiAccountDisplayLabel: () => '', getLocalWabiAccountKey: () => '' }));
mock.module('./serverUrl', () => ({ getServerUrl: () => 'https://a.test' }));
const { importedFieldWords } = await import('./localWabiProfileImport');

const words = (catalog: { profile_settings: Record<string, string> }) => (key: string) => catalog.profile_settings[key.replace('profile_settings.', '')];

test('what was copied from another account is said in the language of the app', () => {
	expect(importedFieldWords(['displayName', 'profilePicture'], words(en), 'en')).toBe(`${en.profile_settings.copied_name} and ${en.profile_settings.copied_picture}`);
	expect(importedFieldWords(['displayName', 'profilePicture'], words(es), 'es')).toBe(`${es.profile_settings.copied_name} y ${es.profile_settings.copied_picture}`);
	expect(importedFieldWords(['profilePicture'], words(th), 'th')).toBe(th.profile_settings.copied_picture);
	expect(importedFieldWords(['displayName', 'profilePicture'], words(th), 'th')).not.toMatch(/[a-z]/i);
});
