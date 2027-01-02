/**
 * Every kind of thing with a menu of its own. `scripts/right-click-browser-smoke.mjs` opens each of
 * them with the right button, a long press and the keyboard: a new kind is red there until the check
 * goes to it, and `thingMenus.guard.test.ts` is red for a new list whose rows have no menu.
 */
export const THING_KINDS = [
	'file', 'folder',
	'note',
	'wiki_page',
	'thread',
	'work', 'album',
	'event', 'day', 'task', 'card', 'project', 'day_entry',
	'room',
	'document', 'picture', 'office_file',
	'sheet', 'cell', 'chart',
	'call_tile',
	'link',
	'gif', 'emote',
	'game',
	'place', 'spot', 'spot_list',
	'invitation'
] as const;

export type ThingKind = (typeof THING_KINDS)[number];
