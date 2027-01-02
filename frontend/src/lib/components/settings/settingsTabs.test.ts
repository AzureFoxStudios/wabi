/**
 * Settings content tabs (design contract §8.9, §9.1, §9.4): each tab on the kit, saying who it
 * is for, with developer instruments out of member UI. Source guards plus the small models the
 * tabs render from.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CONNECTION_DETAILS_KEY, readConnectionDetailsPreference, shouldMirrorConnectionDetails, writeConnectionDetailsPreference } from './connectionDetailsSetting';
import { OFFICE_ADDON_ROWS, RETIRED_LOCAL_ADDON_CONTROLS, officeAddonState } from './officeAddonsSetting';
import { LOCAL_ADDON_CONTROL_META } from './addonSettingsRegistry';
import { inEnglish } from '../../i18n/sourceEnglish';

const read = (path: string) => inEnglish(readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));

const tabs = {
	profile: read('./ProfileSettingsTab.svelte'),
	notifications: read('./NotificationsSettingsTab.svelte'),
	audio: read('./AudioSettingsTab.svelte'),
	server: read('./ServerSettingsTab.svelte'),
	about: read('./AboutSettingsTab.svelte'),
	emoji: read('./EmojiSettingsTab.svelte'),
	addons: read('./AddonSettingsTab.svelte'),
	admin: read('./AdminSettingsTab.svelte'),
	boost: read('./VolunteerBoostCard.svelte'),
	diagnostics: read('./ConnectionDiagnostics.svelte'),
	tailcat: read('./TailcatConnectionCard.svelte'),
	storage: read('../StorageSettings.svelte'),
	decorations: read('../ProfileAppearanceControls.svelte')
};
const sections = ['Appearance', 'Chat', 'Identity', 'Media', 'Navigation', 'Notifications', 'Search', 'Spoilers', 'Utilities'].map((name) =>
	read(`./addons/${name}Section.svelte`)
);
const addonRow = read('./addons/AddonRow.svelte');
const everything = [...Object.values(tabs), ...sections, addonRow];

class MemoryStorage {
	private values = new Map<string, string>();
	getItem(key: string) {
		return this.values.get(key) ?? null;
	}
	setItem(key: string, value: string) {
		this.values.set(key, value);
	}
}

describe('every settings tab uses the kit', () => {
	test('no native dialogs, selects, details or ON/OFF text toggles', () => {
		for (const source of everything) {
			expect(source).not.toMatch(/\b(window\.)?(alert|confirm|prompt)\(/);
			expect(source).not.toMatch(/<select\b|<details\b/);
			expect(source).not.toMatch(/class="toggle-btn|settings-group-card|setting-item/);
		}
	});

	test('add-on options are switch rows, not native checkboxes', () => {
		for (const source of sections) expect(source).not.toContain('type="checkbox"');
		expect(sections.join('\n')).toContain('class="addon-option"');
	});

	test('maturity tags carry the base tag class', () => {
		for (const source of everything) {
			for (const match of source.matchAll(/class="([^"]*w-tag--mat[^"]*)"/g)) {
				expect(match[1].split(/\s+/)).toContain('w-tag');
			}
		}
	});

	test('labels are sentence case (settings#13)', () => {
		const joined = everything.join('\n');
		for (const titleCase of ['Desktop Notifications', 'Suppress All Role', 'Show Message Preview', 'Server Management', 'Reset Usage Counters', 'Reset Unicode Counters', 'System Default']) {
			expect(joined).not.toContain(titleCase);
		}
	});
});

describe('Audio & video › Troubleshooting', () => {
	test('connection details are a per-device switch, off by default', () => {
		const storage = new MemoryStorage();
		expect(readConnectionDetailsPreference(storage)).toBe(false);
		writeConnectionDetailsPreference(true, storage);
		expect(storage.getItem(CONNECTION_DETAILS_KEY)).toBe('on');
		expect(readConnectionDetailsPreference(storage)).toBe(true);
		writeConnectionDetailsPreference(false, storage);
		expect(readConnectionDetailsPreference(storage)).toBe(false);
		expect(readConnectionDetailsPreference(null)).toBe(false);
	});

	test('flipping the switch never moves a live call (the Calls page store docks a full-window call)', () => {
		expect(shouldMirrorConnectionDetails(false, 0)).toBe(true);
		expect(shouldMirrorConnectionDetails(true, 0)).toBe(false);
		expect(shouldMirrorConnectionDetails(false, 1)).toBe(false);
		expect(tabs.audio).not.toMatch(/^\s*callConnectionDetailsOpen\.set\(on\);/m);
		expect(tabs.audio).toContain('if (shouldMirrorConnectionDetails(get(isInCall), get(callSessions).size)) callConnectionDetailsOpen.set(on);');
	});
});

describe('About', () => {
	test('memory telemetry exists only in dev builds outside the showcase', () => {
		expect(tabs.about).toContain('const showDevInstruments = isDevBuild && !isShowcaseMode();');
		expect(tabs.about).toContain('{#if showDevInstruments}');
		const gate = tabs.about.indexOf('{#if showDevInstruments}');
		expect(tabs.about.indexOf('Sample memory use')).toBeGreaterThan(gate);
	});
});

describe('Privacy & security › This device (the old Server tab)', () => {
	test('device options say whose they are; the boost card keeps EXPERIMENTAL', () => {
		expect(tabs.server).toContain('Saved on this device · not shared');
	});

	test('raw error text is logged, not shown', () => {
		for (const source of [tabs.boost, tabs.tailcat, tabs.storage]) {
			expect(source).not.toMatch(/error = e instanceof Error \? e\.message/);
		}
	});
});

describe('Add-ons', () => {
	test('Sheets and Present are per-device switches with PREVIEW and consent facts', () => {
		expect(OFFICE_ADDON_ROWS.map((row) => [row.id, row.other])).toEqual([['sheets', 'present'], ['present', 'sheets']]);
		for (const fact of ['Its editor loads only when you open', 'Turning it on shares no files.', 'stays as it is.']) expect(tabs.addons).toContain(fact);
	});

	test('the row hint states availability and this device choice', () => {
		expect(officeAddonState(null, false)).toBe('addon.office_checking');
		expect(officeAddonState(false, true)).toBe('addon.office_not_in_build');
		expect(officeAddonState(true, true)).toBe('addon.office_on');
		expect(officeAddonState(true, false)).toBe('addon.office_off');
	});

	test('a retired control is neither rendered nor counted', () => {
		for (const id of RETIRED_LOCAL_ADDON_CONTROLS) {
			expect(sections.join('\n')).not.toContain(`localAddonControlMatches('${id}')`);
			// The registry entry belongs to another package; the page still has to skip it.
			if (Object.hasOwn(LOCAL_ADDON_CONTROL_META, id)) expect(tabs.addons).toContain('RETIRED_LOCAL_ADDON_CONTROLS.has(id)');
		}
	});
});
