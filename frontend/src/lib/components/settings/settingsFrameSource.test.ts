/**
 * Source guards for the Settings frame and Appearance (design contract §8.9, §7.25, §5.2).
 * They pin structure that a refactor could silently lose: the kit dialog, the vertical
 * tablist, the confirm on Sign out, one chat-background picker, role-only colors.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SETTINGS_PARTS, SETTINGS_SEARCH_INDEX, type SettingsTab } from './settingsFrame';
import { inEnglish } from '../../i18n/sourceEnglish';

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

const settings = read('../Settings.svelte');
const appearance = read('./AppearanceSettingsTab.svelte');
const accessibility = read('./AccessibilitySettingsTab.svelte');
const chatPage = read('./ChatSettingsTab.svelte');
const layoutPage = read('./LayoutSettingsTab.svelte');
const desktopPage = read('./DesktopSettingsTab.svelte');
const skin = read('../../../styles/settings-skin.css');
const appearanceCss = read('../../../styles/components/settings-appearance.css');
const legacySheets = [
	'../../../styles/components/settings-nav.css',
	'../../../styles/components/settings-controls.css',
	'../../../styles/components/settings-core-part1.css',
	'../../../styles/components/settings-core-part2.css',
	'../../../styles/components/settings-core-part3.css'
].map(read);

describe('Settings frame', () => {
	/* Settings sits in <body>, above the app's own layer. A picker drawn inside the app is behind it
	   whatever its z-index: on a phone "Change picture" then seemed to do nothing (25 December 2026). */
	test('the profile picture picker opens above Settings, not behind it', () => {
		const picker = read('../AvatarEditor.svelte');
		expect(settings).toMatch(/<AvatarEditor[^>]*overlayZIndex=\{'var\(--z-settings-nested\)'\}/);
		expect(picker).toMatch(/<BaseModal \{isOpen\} \{overlayZIndex\}/);
		expect(picker).not.toContain('class="modal-overlay"');
		expect(read('../BaseModal.svelte')).toContain('use:portal={portalTarget}');
	});

	test('Privacy & security says "Not independently verified" with experimental encryption (§9.2)', () => {
		expect(settings).toContain("$t('privacy.explanation')");
		expect(settings).toMatch(/state === 'experimental-encryption'\}\{words\.sentence\}/);
	});

	test('Sign out is a quiet item that asks first; no native alerts remain', () => {
		expect(settings).toContain('async function handleSignOut');
		expect(settings).toMatch(/handleSignOut\(\)[^]{0,120}await confirmSignOut\(/);
		expect(settings).not.toMatch(/\balert\(/);
	});
});

describe('Search settings', () => {
	/** The sources that render each page (Settings.svelte draws the Privacy & security intro). */
	const pageSources: Record<SettingsTab, string[]> = {
		profile: ['./ProfileSettingsTab.svelte'],
		privacy: ['../Settings.svelte', './ServerSettingsTab.svelte', './VolunteerBoostCard.svelte', './FileOfferPolicyRow.svelte', './PhotoPlaceRow.svelte'],
		notifications: ['./NotificationsSettingsTab.svelte'],
		appearance: ['./AppearanceSettingsTab.svelte', './ChatBackdropSettings.svelte', '../UniformFontMode.svelte', '../../effects/MouseFeelerSettings.svelte', '../../effects/CRTSettings.svelte', '../../uploadArrival/UploadArrivalSettings.svelte', '../../projectNews/NewsSettings.svelte'],
		chat: ['./ChatSettingsTab.svelte'],
		layout: ['./LayoutSettingsTab.svelte'],
		desktop: ['./DesktopSettingsTab.svelte'],
		accessibility: ['./AccessibilitySettingsTab.svelte'],
		// The page's own words come from the English catalog (settings.keyboard.*), not literals in the component.
		keyboard: ['./KeyboardSettingsTab.svelte', '../../i18n/locales/en.json'],
		audio: ['./AudioSettingsTab.svelte'],
		games: ['../../games/GamesSettingsEntry.svelte'],
		addons: ['./AddonSettingsTab.svelte'],
		emojis: ['./EmojiSettingsTab.svelte'],
		storage: ['../StorageSettings.svelte'],
		// Its words come from the English catalog (my_ai.*).
		my_ai: ['./MyAiSettingsTab.svelte', '../../i18n/locales/en.json'],
		admin: ['./AdminSettingsTab.svelte'],
		about: ['./AboutSettingsTab.svelte', './WhatsNew.svelte']
	};

	test('every result names words that are on its page, so it never promises a setting that is not there', () => {
		const missing = SETTINGS_SEARCH_INDEX.filter((entry) => {
			const text = pageSources[entry.tab].map((path) => inEnglish(read(path))).join('\n').toLowerCase();
			return !text.includes(entry.label.toLowerCase());
		}).map((entry) => `${entry.tab}: ${entry.label}`);
		expect(missing).toEqual([]);
	});

	test('a result looks for the very words the row is drawn with, whatever the language', () => {
		const other = SETTINGS_SEARCH_INDEX.filter((entry) => !entry.labelKey.startsWith('settings.tabs.')
			&& !pageSources[entry.tab].some((path) => read(path).includes(entry.labelKey))).map((entry) => `${entry.tab}: ${entry.labelKey}`)
			// The Keyboard page is read through the catalog above.
			.filter((entry) => !entry.startsWith('keyboard:'));
		expect(other).toEqual([]);
	});

	test('what Settings asks and says itself is translated', () => {
		expect(settings).not.toMatch(/(title|body|confirm): '[A-Z]/);
		expect(settings).not.toMatch(/(Status|Note|Message) = '[A-Z]/);
	});
});

describe('long pages come in parts, and long lists fold', () => {
	const pages: Partial<Record<SettingsTab, string>> = { profile: read('./ProfileSettingsTab.svelte'), privacy: settings, appearance };
	const part = read('./SettingsPart.svelte');
	const parts = read('./SettingsParts.svelte');
	const fold = read('./SettingsFold.svelte');

	test('every part named in the strip is drawn on its page, once and in that order', () => {
		expect(Object.keys(SETTINGS_PARTS).sort()).toEqual(Object.keys(pages).sort());
		for (const [page, source] of Object.entries(pages)) {
			const drawn = [...source.matchAll(new RegExp(`<SettingsPart page="${page}" part="([a-z]+)">`, 'g'))].map((match) => match[1]);
			expect(drawn, page).toEqual(SETTINGS_PARTS[page as SettingsTab]!.map((entry) => entry.id));
		}
	});

	test('a part or group that is not on show stays mounted, so nothing typed in it is lost', () => {
		expect(part).toMatch(/hidden=\{!open\}[^\n]*>\s*\{@render children\(\)\}/);
		expect(fold).toMatch(/hidden=\{!shown\}>\{@render children\(\)\}/);
		for (const source of [part, fold]) expect(source).not.toMatch(/\{#if (open|shown)\}/);
	});

	test('the strip is a tablist with one tab stop, and each part is the panel of its tab', () => {
		expect(parts).toContain('role="tablist"');
		expect(parts).toContain('tabindex={part.id === current ? 0 : -1}');
		expect(parts).toContain('aria-controls="settings-part-{part.id}"');
		expect(part).toContain('id="settings-part-{part}" role="tabpanel" aria-labelledby="settings-parttab-{part}"');
		expect(settings).toContain('<SettingsParts page={activeSettingsTab}');
	});

	test('whatever is searched for is brought into view first: its part by name, then anything that folds it', () => {
		const open = settings.slice(settings.indexOf('function openSearchResult'), settings.indexOf('async function revealSetting'));
		expect(open).toContain('if (result.part) openPart(result.tab, result.part);');
		const reveal = settings.slice(settings.indexOf('async function revealSetting'), settings.indexOf('function handleFrameKeydown'));
		expect(reveal).toContain('askToReveal(match)');
		expect(reveal.indexOf('askToReveal(match)')).toBeLessThan(reveal.indexOf('centeredScrollTop('));
		expect(part).toContain('use:onReveal={() => openPart(page, part)}');
		expect(fold).toContain('use:onReveal={() => (open = true)}');
	});

	test('a page asked for by what is on it opens at that part', () => {
		expect(settings).toContain("if (requestedTab === 'server') openPart('privacy', 'device');");
		expect(settings).toContain("openPart('profile', 'account')");
		// Rule 13: who can read your messages is the first thing on the page, and never folded.
		const privacy = settings.slice(settings.indexOf('part="messages"'), settings.indexOf('part="files"'));
		expect(privacy).toContain('id="privacy-who-reads"');
		expect(privacy).not.toContain('SettingsFold');
	});

	test('a profile that cannot be saved shows the field that is wrong', () => {
		expect(pages.profile).toMatch(/openPart\('profile', 'about'\)/);
	});

	test('add-ons and shortcuts fold by kind, say how many, and open while something is searched for', () => {
		const addons = read('./AddonSettingsTab.svelte');
		expect(addons).toMatch(/<SettingsFold id=\{`addons-kind-\$\{id\}`\}[^>]*state=\{\$t\('addon\.kind_on'[^>]*forced=\{filtering\}/);
		expect(read('./KeyboardSettingsTab.svelte')).toMatch(/<SettingsFold[^>]*forced=\{/);
	});
});

describe('Appearance', () => {
	test('six themes are on show and the rest fold out below, as two radio groups that never repeat a theme', () => {
		const more = appearance.slice(appearance.indexOf('theme-picker__more'), appearance.indexOf('</SettingsPart>'));
		expect(more).toContain('aria-expanded={showMoreThemes}');
		expect(more).toContain("aria-controls={showMoreThemes ? 'appearance-more-themes' : undefined}");
		expect(more).toContain('role="radiogroup" aria-labelledby="appearance-more-title"');
		expect(appearance).toContain('frontThemeIds(');
	});

	test('settings rows use the kit switch and segmented control, not ON/OFF buttons or checkboxes', () => {
		for (const source of [appearance, accessibility, chatPage, layoutPage, desktopPage]) {
			expect(source).not.toContain('toggle-btn');
			expect(source).not.toContain('class="segmented"');
			expect(source).not.toContain('type="checkbox"');
			expect(source).not.toContain('<details');
		}
	});
});

test('every place that opens Settings at a page names it the way the listener reads it', () => {
	const callers = ['../../../routes/(app)/+page.svelte', '../CallControls.svelte', '../CallModal.svelte', '../UserPopoutImpl.svelte', '../../workspaces/ArtifactShell.svelte'];
	for (const caller of callers) {
		// A bare string was ignored, so the low-power notice's link opened Profile.
		expect(read(caller)).not.toMatch(/'wabi:open-settings', \{ detail: '/);
		expect(read(caller)).toMatch(/'wabi:open-settings', \{ detail: \{ tab: '/);
	}
	// The listener passes every page on; a list of four here sent "Keyboard" to Profile as well.
	expect(read('../MainLayout.svelte')).toContain('if (tab) requestedSettingsTab = tab;');
});

describe('settings styles', () => {
	const sheets = [skin, appearanceCss, ...legacySheets];

	test('no !important, no thin native scrollbars, no transition: all', () => {
		for (const css of sheets) {
			expect(css).not.toContain('!important');
			expect(css).not.toMatch(/scrollbar-width:\s*thin/);
			expect(css).not.toMatch(/transition:\s*all\b/);
		}
	});

	test('selection grammar: raised fill with the signature glyph, ringed in High Contrast, no left bars', () => {
		for (const css of sheets) expect(css).not.toMatch(/inset [23]px 0 0/);
	});

	test('the selected segmented key is paper, never an accent fill', () => {
		for (const css of sheets) expect(css).not.toMatch(/\.active \{[^}]*background: var\(--w-accent\)/);
	});
});
