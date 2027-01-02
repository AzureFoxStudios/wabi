import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
	ACCESSIBILITY_TEXT_SIZES,
	APPEARANCE_ACCOUNT_SCOPE_NOTE,
	APPEARANCE_TEXT_SIZES,
	DEVICE_SCOPE_NOTE,
	layoutScopeHint,
	ROW_FOCUS_SELECTORS,
	centeredScrollTop,
	dockLimitOptions,
	rowFocusTarget,
	FOOT_PAGE,
	openPartId,
	SETTINGS_PAGES,
	SETTINGS_PARTS,
	SETTINGS_SEARCH_INDEX,
	resolveSettingsRequest,
	searchDestinations,
	searchSettings,
	settingsNavGroups,
	settingsScopeNote,
	settingsTabOrder,
	textSizeOptions,
	textSizeValue
} from './settingsFrame';
import { searchLongLists } from './settingsLongLists';
import { pageSearch, takePageSearch } from './settingsParts';
import { THEMES } from '../../theme/themes';
import es from '../../i18n/locales/es.json';
import th from '../../i18n/locales/th.json';
import { englishFor } from '../../i18n/sourceEnglish';
import { get } from 'svelte/store';
import { ICONS } from '../ui/icons';

const en = JSON.parse(readFileSync(fileURLToPath(new URL('../../i18n/locales/en.json', import.meta.url)), 'utf8'));
const lookup = (key: string) => key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], en);

describe('settings nav', () => {
	test('groups are Account, This device and the community, with About in the foot', () => {
		const groups = settingsNavGroups('Common Ground', true);
		expect(groups.map((group) => group.label)).toEqual(['Account', 'This device', 'Common Ground']);
	});

	test('Admin is only listed for people who can manage the community', () => {
		expect(settingsNavGroups('Common Ground', false)[2].pages.map((page) => page.id)).toEqual(['emojis']);
		expect(settingsTabOrder(false)).not.toContain('admin');
		expect(settingsTabOrder(true)).toContain('admin');
	});

	test('Desktop app is only listed, and only found, in the desktop app', () => {
		expect(settingsTabOrder(true)).not.toContain('desktop');
		expect(settingsNavGroups('Common Ground', false, { desktopApp: true })[1].pages.map((page) => page.id)).toEqual([
			'appearance', 'chat', 'layout', 'accessibility', 'keyboard', 'audio', 'desktop', 'addons', 'games', 'storage'
		]);
		expect(searchSettings('update', true).map((result) => result.tab)).not.toContain('desktop');
		expect(searchSettings('update', false, 8, { desktopApp: true })[0]).toMatchObject({ tab: 'desktop', label: 'Check for updates' });
	});

	test('My AI is only listed for people who can have one, whoever manages the community', () => {
		const keeper = { canKeepAi: true };
		expect(settingsNavGroups('Common Ground', false, keeper)[2].pages.map((page) => page.id)).toEqual(['emojis', 'my_ai']);
		expect(settingsNavGroups('Common Ground', true, keeper)[2].pages.map((page) => page.id)).toEqual(['emojis', 'my_ai', 'admin']);
		for (const admin of [false, true]) expect(settingsTabOrder(admin, { desktopApp: true })).not.toContain('my_ai');
		expect(settingsTabOrder(false, keeper)).not.toContain('admin');
		expect(settingsTabOrder(true, keeper)).not.toContain('desktop');
		expect(searchSettings('my ai', true, 8, { desktopApp: true })).toEqual([]);
		expect(searchSettings('my ai', false, 8, keeper)[0].tab).toBe('my_ai');
	});

	test('an unnamed community still gets a kicker', () => {
		expect(settingsNavGroups('  ', false)[2].label).toBe('This community');
	});

	test('tab order is the nav order with About last (arrow keys follow it)', () => {
		expect(settingsTabOrder(true)).toEqual([
			'profile', 'privacy', 'notifications', 'appearance', 'chat', 'layout', 'accessibility', 'keyboard', 'audio', 'addons', 'games', 'storage', 'emojis', 'admin', 'about'
		]);
	});

	test('every page has an English label in the locale pack and a registered icon', () => {
		for (const page of Object.values(SETTINGS_PAGES)) {
			expect(lookup(page.labelKey)).toBe(page.label);
			expect(ICONS[page.icon]).toBeDefined();
		}
	});
});

describe('the parts of a long page', () => {
	const catalogs = ['en', 'es', 'th'].map((code) => [code, JSON.parse(readFileSync(fileURLToPath(new URL(`../../i18n/locales/${code}.json`, import.meta.url)), 'utf8'))] as const);
	const pages = Object.entries(SETTINGS_PARTS) as [keyof typeof SETTINGS_PARTS, NonNullable<(typeof SETTINGS_PARTS)[keyof typeof SETTINGS_PARTS]>][];

	test('have different names on one page, in every language', () => {
		for (const [code, catalog] of catalogs) {
			for (const [page, parts] of pages) {
				const names = parts.map((part) => part.labelKey.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], catalog));
				for (const name of names) expect(typeof name === 'string' && name.length > 0, `${code} ${page}`).toBe(true);
				expect(new Set(names).size, `${code} ${page}`).toBe(parts.length);
			}
		}
	});

	test('the first is shown until another one was opened; a name from an older version falls back to it', () => {
		for (const [page, parts] of pages) {
			expect(openPartId(page, {})).toBe(parts[0].id);
			expect(openPartId(page, { [page]: parts[1].id })).toBe(parts[1].id);
			expect(openPartId(page, { [page]: 'gone' })).toBe(parts[0].id);
		}
		expect(openPartId('chat', { chat: 'theme' })).toBeNull();
	});

	test('everything search can find on such a page says which part it is in, and every part can be found', () => {
		for (const [page, parts] of pages) {
			const named = SETTINGS_SEARCH_INDEX.filter((entry) => entry.tab === page).map((entry) => entry.part);
			expect([...new Set(named)].sort(), page).toEqual(parts.map((part) => part.id).sort());
		}
		for (const entry of SETTINGS_SEARCH_INDEX) if (!SETTINGS_PARTS[entry.tab]) expect(entry.part, entry.label).toBeUndefined();
	});
});

describe('what is folded away can still be searched for', () => {
	const say = (key: string) => englishFor(key) ?? key;
	const found = (query: string) => searchLongLists(query, false, say).map(({ tab, count }) => [tab, count! > 0]);

	test('an add-on or a shortcut is offered as its page with the search typed in', () => {
		expect(searchLongLists(' spoiler ', false, say).at(-1)).toMatchObject({ tab: 'addons', within: 'spoiler', pageLabel: 'Add-ons', count: 4 });
		expect(found('mention')).toContainEqual(['addons', true]);
		expect(found('search')).toContainEqual(['keyboard', true]);
	});

	test('nothing is offered for a letter or two, or for words that are nowhere', () => {
		for (const query of ['', 'a', 'sp', 'no-such-thing']) expect(searchLongLists(query, false, say)).toEqual([]);
	});

	test('the search is handed to the page it is for, once', () => {
		pageSearch.set({ page: 'addons', query: 'spoiler' });
		expect(takePageSearch(get(pageSearch), 'keyboard')).toBeNull();
		expect(takePageSearch(get(pageSearch), 'addons')).toBe('spoiler');
		expect(get(pageSearch)).toBeNull();
	});

	test('every theme is found by its name, in either script', () => {
		for (const theme of Object.values(THEMES)) for (const name of theme.name.split(' · ')) {
			expect(searchLongLists(name, false, say).find((result) => result.theme === theme.id), name).toMatchObject({ tab: 'appearance', part: 'theme', label: theme.name });
		}
	});
});

describe('settings requests', () => {
	test('the old Server page opens Privacy & security, where its device choices now live', () => {
		expect(resolveSettingsRequest('server')).toBe('privacy');
	});

	test('known pages open as asked; unknown requests do nothing', () => {
		for (const request of ['profile', 'notifications', 'audio', 'addons', 'chat', 'layout', 'accessibility', 'desktop'] as const) expect(resolveSettingsRequest(request)).toBe(request);
		expect(resolveSettingsRequest('nope')).toBeNull();
		expect(resolveSettingsRequest(null)).toBeNull();
	});
});

describe('scope notes', () => {
	test('device pages say they stay on this device; community pages say who sees them', () => {
		for (const tab of ['appearance', 'chat', 'layout', 'accessibility', 'audio', 'desktop', 'addons'] as const) {
			expect(settingsScopeNote(tab, 'Common Ground')).toBe(DEVICE_SCOPE_NOTE);
		}
		for (const tab of ['chat', 'accessibility', 'audio', 'desktop', 'addons'] as const) {
			expect(settingsScopeNote(tab, 'Common Ground', true)).toBe(DEVICE_SCOPE_NOTE);
		}
		expect(DEVICE_SCOPE_NOTE).toBe('Saved on this device · not shared');
		expect(settingsScopeNote('emojis', 'Common Ground')).toBe('Visible to members of Common Ground');
		// Members never see the Admin page; what is true of it is that its choices are everyone's.
		expect(settingsScopeNote('admin', 'Common Ground')).toBe('Changes here apply to everyone in Common Ground');
	});

	test('Profile names what members see (its password and payment rows are not shown to them)', () => {
		expect(settingsScopeNote('profile', 'Common Ground')).toBe('Your profile is visible to members of Common Ground');
		expect(settingsScopeNote('profile', ' ')).toBe('Your profile is visible to members of this community');
	});

	test('signed in, Appearance says the theme and background image follow the account (they are saved there)', () => {
		expect(settingsScopeNote('appearance', 'Common Ground', true)).toBe(APPEARANCE_ACCOUNT_SCOPE_NOTE);
		expect(APPEARANCE_ACCOUNT_SCOPE_NOTE).toBe('Theme and background image follow your account');
		expect(APPEARANCE_ACCOUNT_SCOPE_NOTE).not.toContain('not shared');
	});

	test('the signed-in header makes no claim about "the rest": Navigation side and the server rail follow the account too', () => {
		// They live in the /api/user/layout container (layoutPersistence queuePersist, railLayout.ts),
		// so a header saying everything else stays on this device would be false for them.
		expect(APPEARANCE_ACCOUNT_SCOPE_NOTE).not.toMatch(/rest|this device|everything else/i);
	});
});

describe('Layout & panels locality line', () => {
	test('signed in, it names the rows saved to the account (the others are this device, as the nav group says)', () => {
		expect(layoutScopeHint(true, false)).toBe('Navigation side and the server rail follow your account.');
	});

	test('the desktop app adds its layout presets, which are part of the same saved layout', () => {
		expect(layoutScopeHint(true, true)).toBe('Navigation side, the server rail and layout presets follow your account.');
	});

	test('it is a one-line section hint (§8.9: one-line hints; .settings-block__hint is 68ch)', () => {
		for (const presets of [false, true]) expect(layoutScopeHint(true, presets).length).toBeLessThanOrEqual(72);
	});

	test('signed out there is no line: nothing leaves the device and the header already says so', () => {
		expect(layoutScopeHint(false, false)).toBe('');
		expect(layoutScopeHint(false, true)).toBe('');
		expect(settingsScopeNote('layout', 'Common Ground', false)).toBe(DEVICE_SCOPE_NOTE);
	});

	test('signed in, the header makes no claim: the line says which rows leave the device', () => {
		expect(settingsScopeNote('layout', 'Common Ground', true)).toBe('');
	});
});

describe('scope notes on other pages', () => {
	test('Notifications never claims "this device": its push choices are account switches for every device', () => {
		expect(settingsScopeNote('notifications', 'Common Ground')).toBe('');
		expect(settingsScopeNote('notifications', 'Common Ground', true)).toBe('');
	});

	test('pages that mix both or only describe have no note', () => {
		for (const tab of ['privacy', 'games', 'storage', 'about', 'notifications'] as const) expect(settingsScopeNote(tab, 'Common Ground')).toBe('');
	});
});

describe('landing on a searched row', () => {
	/** A row stand-in: answers querySelector from a selector → element map. */
	const rowWith = (found: Record<string, string>) => ({ querySelector: (selector: string) => found[selector] ?? null });
	const [checkedRadio, tabStop, firstControl] = ROW_FOCUS_SELECTORS;

	test('focus goes to the checked option, never to an unchecked segment key', () => {
		expect(checkedRadio).toBe('[role="radio"][aria-checked="true"]');
		expect(rowFocusTarget(rowWith({ [checkedRadio]: '100%', [firstControl]: '90%' }))).toBe('100%');
	});

	test('then the row tab stop, then its first enabled control; nothing when the row has none', () => {
		expect(rowFocusTarget(rowWith({ [tabStop]: 'theme', [firstControl]: 'more' }))).toBe('theme');
		expect(rowFocusTarget(rowWith({ [firstControl]: 'switch' }))).toBe('switch');
		expect(firstControl).toContain(':not([tabindex="-1"])');
		expect(rowFocusTarget(rowWith({}))).toBeNull();
	});

	test('only the page column scrolls, to centre the row, clamped to what it can scroll', () => {
		const scroller = { scrollTop: 0, top: 100, height: 600, scrollHeight: 2000 };
		expect(centeredScrollTop(scroller, { top: 900, height: 80 })).toBe(540);
		expect(centeredScrollTop({ ...scroller, scrollTop: 300 }, { top: 150, height: 80 })).toBe(90);
		expect(centeredScrollTop(scroller, { top: 120, height: 80 })).toBe(0);
		expect(centeredScrollTop(scroller, { top: 5000, height: 80 })).toBe(1400);
	});
});

describe('layout limits', () => {
	test('"Panels pinned side by side" offers every limit the store accepts, 1 to 12', () => {
		const options = dockLimitOptions(12);
		expect(options).toHaveLength(12);
		expect(options[0]).toEqual({ value: '1', label: '1 panel' });
		expect(options[11]).toEqual({ value: '12', label: '12 panels' });
	});
});

describe('search settings', () => {
	test('a label prefix ranks first and names its page', () => {
		const [first] = searchSettings('text', false);
		expect(first).toMatchObject({ tab: 'appearance', label: 'Text size', pageLabel: 'Appearance' });
	});

	test('keywords find settings by other words', () => {
		expect(searchSettings('dark mode', false)[0]).toMatchObject({ tab: 'appearance', label: 'Theme' });
		expect(searchSettings('gps', false)[0]).toMatchObject({ tab: 'privacy', label: 'Directions GPS' });
		expect(searchSettings('avatar', false).map((result) => result.label)).toContain('Profile picture');
	});

	test('accents and case do not matter', () => {
		expect(searchSettings('ESPANOL', false)[0]).toMatchObject({ label: 'Language' });
		expect(searchSettings('  Reduce   MOTION ', false).map((result) => result.tab)).toEqual(['appearance', 'accessibility']);
	});

	test('admin-only results are hidden from members', () => {
		expect(searchSettings('dashboard', false)).toEqual([]);
		expect(searchSettings('dashboard', true)[0]).toMatchObject({ tab: 'admin' });
	});

	const everybody = { desktopApp: true, canKeepAi: true };
	const catalogs = { en, es, th } as unknown as Record<string, Record<string, unknown>>;
	const wordsIn = (language: string) => (key: string) => {
		const found = key.split('.').reduce<unknown>((node, step) => (node as Record<string, unknown> | undefined)?.[step], catalogs[language]);
		return typeof found === 'string' ? found : key;
	};

	test('each row is found by the words on its page, in every language, and the result carries those words', () => {
		for (const language of Object.keys(catalogs)) {
			const words = wordsIn(language);
			for (const entry of SETTINGS_SEARCH_INDEX) {
				const shown = words(entry.labelKey);
				expect(shown, `${language} ${entry.label}`).not.toBe(entry.labelKey);
				if (language === 'en') expect(shown.toLowerCase()).toBe(entry.label.toLowerCase());
				const found = searchSettings(shown, true, 99, everybody, words);
				expect(found.some((result) => result.tab === entry.tab && result.label === shown), `${language} ${shown}`).toBe(true);
			}
		}
	});

	test('the English words still find it in another language', () => {
		expect(searchSettings('reduce motion', false, 8, {}, wordsIn('es'))[0]).toMatchObject({ label: es.settings.appearance.reduce_motion, pageLabel: es.settings.tabs.appearance });
		expect(searchSettings('dark mode', false, 8, {}, wordsIn('th'))[0]).toMatchObject({ tab: 'appearance', label: th.settings.appearance.theme });
	});

	test('a phone is not sent to rows that only a computer has', () => {
		for (const entry of SETTINGS_SEARCH_INDEX.filter((entry) => entry.computer)) {
			expect(searchSettings(entry.label, false).map((result) => result.label)).toContain(entry.label);
			expect(searchSettings(entry.label, false, 8, { phone: true }).map((result) => result.label)).not.toContain(entry.label);
		}
		expect(searchSettings('server rail', false, 8, { phone: true })).toEqual([]);
	});

	test('an empty query finds nothing; results are capped', () => {
		expect(searchSettings('   ', true)).toEqual([]);
		expect(searchSettings('e', true, 5)).toHaveLength(5);
	});
});

describe('text size keys', () => {
	test('Appearance offers 90 / 100 / 112 / 125%; Accessibility adds 150%', () => {
		expect(textSizeOptions(1, APPEARANCE_TEXT_SIZES).map((option) => option.label)).toEqual(['90%', '100%', '112%', '125%']);
		expect(textSizeOptions(1, ACCESSIBILITY_TEXT_SIZES).map((option) => option.label)).toEqual(['90%', '100%', '112%', '125%', '150%']);
	});

	test('a saved scale that is not a key is shown in order, so the control tells the truth', () => {
		const options = textSizeOptions(1.2, APPEARANCE_TEXT_SIZES);
		expect(options.map((option) => option.label)).toEqual(['90%', '100%', '112%', '120%', '125%']);
		expect(textSizeValue(1.2, options)).toBe(1.2);
	});

	test('rounding noise from the old slider still selects the key', () => {
		const options = textSizeOptions(1.1200000001, APPEARANCE_TEXT_SIZES);
		expect(options).toHaveLength(4);
		expect(textSizeValue(1.1200000001, options)).toBe(1.12);
	});
});

describe('translated Settings destinations', () => {
	const translate = (key: string) => ({
		'settings.tabs.profile': 'Perfil', 'settings.parts.look': 'Diseño',
		'settings.tabs.admin': 'Administración', 'settings.tabs.desktop': 'Escritorio'
	} as Record<string, string>)[key] ?? key;

	test('matches the visible title and deep links to a translated part', () => {
		expect(searchDestinations(' PERFIL ', false, {}, translate)[0]).toMatchObject({ tab: 'profile', destination: true });
		expect(searchDestinations('diseno', false, {}, translate)[0]).toMatchObject({ tab: 'profile', part: 'look', pageLabel: 'Perfil' });
		expect(searchDestinations(' ', true, {}, translate)).toEqual([]);
	});
	test('respects roles and desktop availability', () => {
		expect(searchDestinations('admin', false, {}, translate)).toEqual([]);
		expect(searchDestinations('admin', true, {}, translate)[0]?.tab).toBe('admin');
		expect(searchDestinations('escritorio', true, {}, translate)).toEqual([]);
		expect(searchDestinations('escritorio', false, { desktopApp: true }, translate)[0]?.tab).toBe('desktop');
	});
});
