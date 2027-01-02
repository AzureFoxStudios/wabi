// GOOD TEST. Caught: the sign-in page showed raw keys, because some words did not come with the
//   first page. Fixed in 6ac63b7a4.
import { describe, expect, test } from 'bun:test';
import en from './locales/en.json';
import es from './locales/es.json';
import th from './locales/th.json';
import { DOOR_SECTIONS, doorPart, LIGHT_SECTIONS, lightPart, OPENING_SECTIONS } from './door/sections';
import { listLanguagePacks } from './packs';
import { privacyWords, retentionLabel, retentionTitle } from '../privacy/privacyState';

describe('the text that comes with the sign-in page', () => {
	test('every part exists in every language, and nothing else is taken', () => {
		for (const catalog of [en, es, th]) expect(Object.keys(doorPart(catalog)).sort()).toEqual([...DOOR_SECTIONS].sort());
	});

	test('it stays a small part of the whole', () => {
		for (const catalog of [en, es, th]) {
			// Settings is the largest of them; a new large part belongs behind the sign-in page.
			expect(JSON.stringify(doorPart(catalog)).length).toBeLessThan(JSON.stringify(catalog).length / 3);
		}
	});

	test('an invitation brings all its words with it: its page does not wait for the whole file', async () => {
		const files = ['routes/join/+page.svelte', 'lib/hosting/GetOnWithIt.svelte', 'lib/hosting/plainProblem.ts', 'lib/hosting/community.ts', 'lib/hosting/joining.ts', 'lib/firstRoom/FirstRoom.svelte', 'lib/components/ui/PasswordField.svelte'];
		const text = (await Promise.all(files.map((file) => Bun.file(new URL(`../../${file}`, import.meta.url)).text()))).join('\n');
		const at = (words: object, key: string) => key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], words);
		const named = new Set([...text.matchAll(/'([a-z_]+\.[a-z_.]+)'/g)].map((match) => match[1]).filter((key) => at(en, key) !== undefined));
		expect(named.size).toBeGreaterThan(40);
		for (const catalog of [en, es, th]) expect([...named].filter((key) => typeof at(lightPart(catalog), key) !== 'string')).toEqual([]);

		// What the small room after it says about who can read along is put together in privacyState.ts.
		for (const catalog of [en, es, th]) {
			const missing: string[] = [], says = (key: string) => { if (typeof at(lightPart(catalog), key) !== 'string') missing.push(key); return key; };
			privacyWords('server-readable', { surface: 'phone', t: says });
			for (const kept of ['5s', '1m', '30m', '1h', '24h', '7d']) { retentionLabel(kept, says); retentionTitle(kept, says); }
			expect(missing).toEqual([]);
		}
	});

	test('the words of an invitation stay few, and the parts English leaves out of the door belong to it', () => {
		expect(JSON.stringify(lightPart(en)).length).toBeLessThan(JSON.stringify(doorPart(en)).length / 5);
		for (const section of LIGHT_SECTIONS) expect(DOOR_SECTIONS as readonly string[]).toContain(section);
	});

	test('what the opening page tells comes with that page alone', () => {
		for (const catalog of [en, es, th]) expect(Object.keys(doorPart(catalog, OPENING_SECTIONS)).sort()).toEqual([...OPENING_SECTIONS].sort());
		for (const section of OPENING_SECTIONS) expect(DOOR_SECTIONS as readonly string[]).not.toContain(section);
	});

	test('a language of our own has all its forms and is known to be complete', () => {
		for (const pack of listLanguagePacks()) {
			expect(pack.complete).toBe(true);
			expect(pack.loadDoor).toBeFunction();
			expect(pack.loadLight).toBeFunction();
		}
	});
});
