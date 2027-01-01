import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { FILE_OFFER_CHOICES, readFileOfferChoice } from './fileOfferChoice';
import { searchSettings } from '../components/settings/settingsFrame';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const locale = (name: string) => JSON.parse(read(`../i18n/locales/${name}.json`)).file_offers as Record<string, string>;

describe('who may offer a file directly', () => {
	test('only a word this app knows is a choice; nothing is guessed', () => {
		for (const choice of FILE_OFFER_CHOICES) expect(readFileOfferChoice({ allowFrom: choice })).toBe(choice);
		for (const odd of [null, {}, [], 'anybody', { allowFrom: 'family' }, { allowFrom: true }, { error: 'x' }]) {
			expect(readFileOfferChoice(odd)).toBeNull();
		}
	});

	test('the row is on the privacy page and search finds it', () => {
		const settings = read('../components/Settings.svelte');
		const privacy = settings.slice(settings.indexOf("activeSettingsTab === 'privacy'"), settings.indexOf("activeSettingsTab === 'games'"));
		expect(privacy).toContain('<FileOfferPolicyRow />');
		expect(searchSettings('transfer', false)[0]).toMatchObject({ tab: 'privacy', label: locale('en').title });
	});

	test('a refused offer ends the transfer, and says as little about the person as the server does', () => {
		expect(read('../socketConnectionCore.ts')).toContain("on('p2p-error'");
		expect(read('../p2pFileTransfer.ts')).toMatch(/handleP2PRefused[\s\S]{0,400}'failed', named\('transfer\.why_refused'/);
	});

	test('three languages, each in its own words', () => {
		const en = locale('en');
		for (const name of ['es', 'th']) {
			const other = locale(name);
			expect(Object.keys(other)).toEqual(Object.keys(en));
			for (const key of Object.keys(en)) expect(other[key]).not.toBe(en[key]);
		}
	});
});
