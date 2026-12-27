/**
 * Source guards for the Settings frame and Appearance (design contract §8.9, §7.25, §5.2).
 * They pin structure that a refactor could silently lose: the kit dialog, the vertical
 * tablist, the confirm on Sign out, one chat-background picker, role-only colors.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SETTINGS_SEARCH_INDEX, type SettingsTab } from './settingsFrame';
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
		expect(settings).toMatch(/handleSignOut[\s\S]*?confirmAction\(/);
		expect(settings).not.toMatch(/\balert\(/);
	});
});

describe('Search settings', () => {
	/** The sources that render each page (Settings.svelte draws the Privacy & security intro). */
	const pageSources: Record<SettingsTab, string[]> = {
		profile: ['./ProfileSettingsTab.svelte'],
		privacy: ['../Settings.svelte', './ServerSettingsTab.svelte', './VolunteerBoostCard.svelte', './FileOfferPolicyRow.svelte'],
		notifications: ['./NotificationsSettingsTab.svelte'],
		appearance: ['./AppearanceSettingsTab.svelte', './ChatBackdropSettings.svelte', '../UniformFontMode.svelte', '../../effects/MouseFeelerSettings.svelte'],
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
		about: ['./AboutSettingsTab.svelte']
	};

	test('every result names words that are on its page, so it never promises a setting that is not there', () => {
		const missing = SETTINGS_SEARCH_INDEX.filter((entry) => {
			const text = pageSources[entry.tab].map((path) => inEnglish(read(path))).join('\n').toLowerCase();
			return !text.includes(entry.label.toLowerCase());
		}).map((entry) => `${entry.tab}: ${entry.label}`);
		expect(missing).toEqual([]);
	});
});

describe('Appearance', () => {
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
	const callers = ['../../../routes/+page.svelte', '../CallControls.svelte', '../CallModal.svelte', '../UserPopoutImpl.svelte', '../../workspaces/ArtifactShell.svelte'];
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
