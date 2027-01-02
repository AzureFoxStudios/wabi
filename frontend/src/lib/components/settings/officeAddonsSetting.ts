/**
 * Settings › Add-ons › Office tools (design contract §8.9, §9.1): Sheets and Present are optional
 * add-ons and an integration candidate, never a shipped feature. Each row is a per-device switch
 * with its maturity word and the consent facts said before you turn it on.
 */

import type { OfficeAddon } from '$lib/workspaces/addonState';

export const PREVIEW_TITLE = 'Still a preview: something may change or go wrong';
export const OFFICE_KICKER = 'Optional add-on · Preview';

/** The words of each row are in the language files (addon.sheets_summary …, its name in places). */
export const OFFICE_ADDON_ROWS: readonly { id: OfficeAddon; other: OfficeAddon }[] = [
	{ id: 'sheets', other: 'present' },
	{ id: 'present', other: 'sheets' }
];

/** The hint under a row, as its word key: from what this build includes and what this device chose. */
export function officeAddonState(available: boolean | null, enabled: boolean): string {
	if (available === null) return 'addon.office_checking';
	if (!available) return 'addon.office_not_in_build';
	return enabled ? 'addon.office_on' : 'addon.office_off';
}

/**
 * Local add-on controls whose rows were retired but whose registry entry remains (the registry
 * belongs to another package). They never render, so the Add-ons page leaves them out of its
 * "N shown" count. "Show a clear-unread action" stopped changing anything once Mark all read
 * moved into the CHANNELS and channel menus.
 */
export const RETIRED_LOCAL_ADDON_CONTROLS: ReadonlySet<string> = new Set(['read_all_notifications_button']);
