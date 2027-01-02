/**
 * What "Search settings" finds inside long lists. A theme is offered by its name. Add-ons and Keyboard have a
 * search box of their own, so what is found there is one result per page, which opens it with the search typed in.
 */
import { THEMES } from '$lib/theme/themes';
import { countShortcuts, searchShortcutAreas, shortcutAreas } from '$lib/shortcuts/appShortcuts';
import { LOCAL_ADDON_CONTROL_META, type AddonWords } from './addonSettingsRegistry';
import { createAddonSettingsView } from './addonSettingsView';
import { RETIRED_LOCAL_ADDON_CONTROLS } from './officeAddonsSetting';
import { SETTINGS_PAGES, type SettingsSearchResult } from './settingsFrame';

export function searchLongLists(query: string, mac: boolean, say: AddonWords): SettingsSearchResult[] {
	const within = query.trim();
	// One or two letters are in nearly every row.
	if (within.length < 3) return [];
	const themes = Object.values(THEMES)
		.filter((theme) => theme.name.toLowerCase().includes(within.toLowerCase()))
		.map((theme): SettingsSearchResult => ({ tab: 'appearance', part: 'theme', label: theme.name, pageLabel: SETTINGS_PAGES.appearance.label, theme: theme.id }));
	const addons = createAddonSettingsView(within, false, {}, say);
	const found = [
		['addons', Object.keys(LOCAL_ADDON_CONTROL_META).filter((id) => !RETIRED_LOCAL_ADDON_CONTROLS.has(id) && addons.localAddonControlMatches(id)).length],
		['keyboard', countShortcuts(searchShortcutAreas(shortcutAreas(mac), within))]
	] as const;
	return [...themes, ...found.filter(([, count]) => count > 0).map(([tab, count]) => ({ tab, label: within, pageLabel: SETTINGS_PAGES[tab].label, within, count }))];
}
