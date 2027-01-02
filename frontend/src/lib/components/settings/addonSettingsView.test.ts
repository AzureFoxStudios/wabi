import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import en from '$lib/i18n/locales/en.json';
import es from '$lib/i18n/locales/es.json';
import th from '$lib/i18n/locales/th.json';
import { ADDON_SECTION_IDS, LOCAL_ADDON_CONTROL_META } from './addonSettingsRegistry';
import { createAddonSettingsView } from './addonSettingsView';
import { RETIRED_LOCAL_ADDON_CONTROLS } from './officeAddonsSetting';

const NO_STATE: Record<string, boolean> = {};
const wordsOf = (catalog: unknown) => (key: string) => key.split('.').reduce<unknown>((node, step) => (node as Record<string, unknown> | undefined)?.[step], catalog) as string ?? key;
const say = wordsOf(en);

describe('add-on settings render snapshots', () => {
	test('every available control contributes to its section and the total', () => {
		const view = createAddonSettingsView('', false, NO_STATE, say);
		let total = 0;
		for (const section of ADDON_SECTION_IDS) {
			const count = Object.entries(LOCAL_ADDON_CONTROL_META).filter(
				([id, meta]) => meta.section === section && view.localAddonControlMatches(id)
			).length;
			expect(view.addonSectionMatchCount(section)).toBe(count);
			total += count;
		}
		expect(view.visibleLocalAddonControlCount).toBe(total);
		expect(view.availableLocalAddonControlCount).toBe(total);
	});

	test('changing the query updates visibility and counts together', () => {
		const before = createAddonSettingsView('', false, NO_STATE, say);
		const after = createAddonSettingsView('MoreQuickReacts', false, NO_STATE, say);
		expect(before.visibleLocalAddonControlCount).toBe(before.availableLocalAddonControlCount);
		expect(after.visibleLocalAddonControlCount).toBe(1);
		expect(after.localAddonControlMatches('more_quick_reacts')).toBe(true);
		expect(after.localAddonControlMatches('spellcheck')).toBe(false);
		expect(after.addonSectionMatchCount('media')).toBe(1);
		// Earlier rendered snapshots never start reading a later query by closure.
		expect(before.localAddonControlMatches('spellcheck')).toBe(true);
	});

	test('enabled-only hides rows reported as off and keeps unreported rows visible', () => {
		const state = { spellcheck: false, char_counter: true };
		const filtered = createAddonSettingsView('', true, state, say);
		expect(filtered.localAddonControlMatches('spellcheck')).toBe(false);
		expect(filtered.localAddonControlMatches('char_counter')).toBe(true);
		// A control that has not reported yet must not disappear.
		expect(filtered.localAddonControlMatches('more_quick_reacts')).toBe(true);
		expect(filtered.visibleLocalAddonControlCount).toBe(
			filtered.availableLocalAddonControlCount - 1
		);
		const unfiltered = createAddonSettingsView('', false, state, say);
		expect(unfiltered.localAddonControlMatches('spellcheck')).toBe(true);
	});

	test('translator settings stay discoverable regardless of runtime detection', () => {
		const view = createAddonSettingsView('translator', false, NO_STATE, say);
		expect(view.visibleLocalAddonControlCount).toBe(1);
		expect(view.localAddonControlMatches('translator_addon')).toBe(true);
		expect(view.addonSectionMatchCount('utilities')).toBe(1);
	});

	test('inventory rows honor the same query and enabled-only filter as local controls', () => {
		const steam = { id: 'steam', name: 'Steam', enabled: false };
		const lore = { id: 'lore', name: 'Lore', enabled: true };
		expect(createAddonSettingsView('steam', false, NO_STATE, say).inventoryAddonMatches(steam, 'server')).toBe(true);
		expect(createAddonSettingsView('steam', false, NO_STATE, say).inventoryAddonMatches(lore, 'server')).toBe(false);
		expect(createAddonSettingsView('no-addon-matches', false, NO_STATE, say).inventoryAddonMatches(steam, 'bundled')).toBe(false);
		expect(createAddonSettingsView('', true, NO_STATE, say).inventoryAddonMatches(steam, 'server')).toBe(false);
		expect(createAddonSettingsView('', true, NO_STATE, say).inventoryAddonMatches(lore, 'server')).toBe(true);
	});

	test('unknown, removed, and nonmatching controls do not advertise phantom matches', () => {
		for (const query of ['not-an-addon-at-all', 'LINE DM', 'PinDMs']) {
			const view = createAddonSettingsView(query, false, NO_STATE, say);
			expect(view.visibleLocalAddonControlCount).toBe(0);
			for (const section of ADDON_SECTION_IDS) {
				expect(view.addonSectionMatchCount(section)).toBe(0);
			}
		}
		expect(
			createAddonSettingsView('', false, NO_STATE, say).localAddonControlMatches('toString')
		).toBe(false);
	});
});

describe('the add-ons speak the language of the app', () => {
	const folder = new URL('./addons/', import.meta.url).pathname;
	const sources = Object.fromEntries(readdirSync(folder).filter((name) => name.endsWith('.svelte')).map((name) => [name, readFileSync(folder + name, 'utf8')]));

	test('no row has a name, a line or a field written into the page in English', () => {
		for (const [name, source] of Object.entries(sources)) {
			const markup = source.slice(source.indexOf('</script>'));
			// An address or a list of language codes as an example is the same everywhere.
			expect((markup.match(/\b(?:label|description|badge|ariaLabel|aria-label|placeholder)="[A-Za-z][^"{]*"/g) ?? []).filter((one) => !/^placeholder="(?:https:|[a-z]{2}, [a-z]{2}")/.test(one)), name).toEqual([]);
			expect(source.match(/^\t+(?:title|body|confirm): '[^']+'/gm) ?? [], name).toEqual([]);
			// Words between two tags; a brand is the same everywhere.
			expect([...markup.replace(/<svelte:|\{[^{}]*\}/g, '').matchAll(/>\s*([A-Z][a-z]+(?: [a-z]+)*)[^<>=]*</g)].map(([, words]) => words), name).toEqual([]);
		}
	});

	test('the search finds a row by the name it shows, in every language', () => {
		const rows = Object.values(sources).join('\n');
		for (const [id, { labelKey }] of Object.entries(LOCAL_ADDON_CONTROL_META)) {
			if (RETIRED_LOCAL_ADDON_CONTROLS.has(id)) { expect(labelKey, id).toBeUndefined(); continue; }
			expect(rows, id).toMatch(new RegExp(`id="${id}"\\s+label=\\{\\$_\\('${labelKey!.replace('.', '\\.')}'\\)\\}`));
			for (const catalog of [en, es, th]) {
				const name = wordsOf(catalog)(labelKey!);
				expect(name, labelKey).not.toBe(labelKey);
				expect(createAddonSettingsView(name, false, NO_STATE, wordsOf(catalog)).localAddonControlMatches(id), `${name} finds ${id}`).toBe(true);
			}
		}
		expect(createAddonSettingsView('silenciados', false, NO_STATE, wordsOf(es)).visibleLocalAddonControlCount).toBe(1);
		// A kind by its name, and the old English words still.
		expect(createAddonSettingsView('การนำทาง', false, NO_STATE, wordsOf(th)).addonSectionMatchCount('navigation')).toBeGreaterThan(2);
		expect(createAddonSettingsView('spoiler', false, NO_STATE, wordsOf(th)).addonSectionMatchCount('spoilers')).toBe(4);
	});
});
