/**
 * What can be done with a thing, in the one order every menu has:
 *
 *   Open · Open in a new tab · Open in a window · Open beside
 *   Copy link · Copy picture or text · Share · Download
 *   Edit · Rename · Move · Pin · the thing's own entries
 *   Lists to pick from, such as "Move to"
 *   Report
 *   Remove or delete (red, and it asks first)
 *
 * A place says what its thing can do (`ThingActions`); this decides where that stands and what it is
 * called. Leave out what the person may not do. What only a setting blocks gets `off`: it is shown
 * grey and says why.
 *
 * No DOM and no stores in here, so the order can be tested by itself.
 */
import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
import type { IconName } from '$lib/components/ui/icons';

type Run = () => unknown;
/** An entry: only what it does, or also what is different about it here. */
export type Act = Run | { run?: Run; label?: string; icon?: IconName; hint?: string; /** Grey, with the reason. */ off?: string | null | false };

/** Something that takes the thing away says how the person is asked, or why nobody has to ask. */
export type Remove = { run: Run; label?: string; hint?: string; off?: string | null | false } & (
	| { ask: { title: string; body?: string; confirm?: string } }
	/** `itself`: `run` asks. `undo`: it can be brought back, such as from the Trash. */
	| { asks: 'itself' | 'undo' }
);

export interface Choice {
	id: string;
	label: string;
	options: { id: string; label: string; checked: boolean; run: Run }[];
	off?: string | null | false;
}

export interface ThingActions {
	open?: Act;
	/** The whole address, with the server in front (thingLinks.ts). Gives "new tab" and "Copy link". */
	href?: string | null;
	/**
	 * For a thing without an address to give away, such as a stored picture, whose link is a key, or an
	 * own note, whose address opens nowhere else: shows it in a new tab. The desktop app has none, so the entry stays away there.
	 */
	newTab?: Run;
	/** A panel or window of its own in Wabi. */
	window?: Act;
	beside?: Act;
	/** Another link than `href`; `null` where the address is of no use to others. */
	copyLink?: string | null;
	copyPicture?: Act;
	copyText?: string | null | (() => string | Promise<string>);
	share?: Act;
	download?: Act;
	edit?: Act;
	rename?: Act;
	move?: Act;
	pin?: { pinned: boolean; run: Run; label?: string; off?: string | null | false };
	/** The thing's own entries, after everything others have too. */
	own?: MenuEntry[];
	/** Lists to pick one from, each under its own heading: "Move to" with the lanes, "Color". */
	choices?: Choice[];
	report?: Act;
	/** More than one where a thing stands in several, such as the row and the column of a cell. */
	remove?: Remove | Remove[];
}

/** What a menu does with the outside world. `thingActs.ts` has the real one. */
export interface ThingWorld {
	t: (key: string) => string;
	/** The desktop app has no tabs: there a web address opens in the person's browser. */
	desktop: boolean;
	/** The address as other programs can use it; null while the private tunnel lets none of them in. */
	outside: (href: string) => string | null;
	newTab: (href: string) => void;
	copy: (what: string | (() => string | Promise<string>), said: string) => void | Promise<void>;
	ask: (question: { title: string; body?: string; confirm: string; cancel: string; danger: true }) => Promise<boolean>;
}

export function buildThingMenu(actions: ThingActions, world: ThingWorld): MenuEntry[] {
	const { t } = world;
	const entry = (id: string, act: Act | undefined, label: string, icon: IconName): MenuEntry[] => {
		if (!act) return [];
		const more = typeof act === 'function' ? { run: act } : act;
		const off = more.off || undefined;
		return [{
			id, label: more.label ?? t(label), icon: more.icon ?? icon, hint: off ?? more.hint, keepCase: !!more.label,
			...(off ? { disabled: true } : { onSelect: () => void more.run?.() })
		}];
	};

	const outside = (href: string | null | undefined) => (href ? world.outside(href) : null);
	const href = outside(actions.href);
	const link = actions.copyLink === undefined ? href : outside(actions.copyLink);
	const text = actions.copyText;
	const groups: MenuEntry[][] = [
		[
			...entry('open', actions.open, 'thing_menu.open', 'arrowRight'),
			...entry('new-tab', href ? () => world.newTab(href) : world.desktop ? undefined : actions.newTab, world.desktop ? 'thing_menu.open_browser' : 'thing_menu.open_new_tab', 'externalLink'),
			...entry('window', actions.window, 'thing_menu.open_window', 'windowNew'),
			...entry('beside', actions.beside, 'thing_menu.open_beside', 'sidebarRight')
		],
		[
			...entry('copy-link', link ? () => world.copy(link, t('thing_menu.link_copied')) : undefined, 'thing_menu.copy_link', 'link'),
			...entry('copy-picture', actions.copyPicture, 'thing_menu.copy_picture', 'image'),
			...entry('copy-text', text ? () => world.copy(text, t('thing_menu.text_copied')) : undefined, 'thing_menu.copy_text', 'copy'),
			...entry('share', actions.share, 'thing_menu.share', 'share'),
			...entry('download', actions.download, 'thing_menu.download', 'download')
		],
		[
			...entry('edit', actions.edit, 'thing_menu.edit', 'pencil'),
			...entry('rename', actions.rename, 'thing_menu.rename', 'type'),
			...entry('move', actions.move, 'thing_menu.move', 'forward'),
			...entry('pin', actions.pin, actions.pin?.pinned ? 'thing_menu.unpin' : 'thing_menu.pin', 'pin'),
			...(actions.own ?? [])
		],
		...(actions.choices ?? []).filter((choice) => choice.options.length > 1).map(({ id, label, options, off }): MenuEntry[] => [
			{ id: `${id}-heading`, type: 'kicker', label },
			...options.map((option): MenuEntry => ({
				id: `${id}-${option.id}`, label: option.label, keepCase: true, role: 'menuitemradio', checked: option.checked,
				...(off ? { disabled: true, hint: off } : { onSelect: () => { if (!option.checked) void option.run(); } })
			}))
		]),
		entry('report', actions.report, 'thing_menu.report', 'flag').map((row) => ({ ...row, seal: true })),
		[actions.remove ?? []].flat().flatMap((remove, index) => entry(index ? `remove-${index}` : 'remove', removing(remove, world), 'thing_menu.delete', 'trash').map((row) => ({ ...row, danger: true })))
	];

	return groups
		.filter((group) => group.some((row) => !row.hidden))
		.flatMap((group, index): MenuEntry[] => (index ? [{ id: `group-${index}`, type: 'separator' }, ...group] : group));
}

function removing(remove: Remove, { ask, t }: ThingWorld): Act {
	const label = remove.label ?? t('thing_menu.delete');
	if (!('ask' in remove)) return { ...remove, label };
	const { title, body, confirm } = remove.ask;
	return {
		label,
		hint: remove.hint,
		off: remove.off,
		run: async () => {
			if (await ask({ title, body, confirm: confirm ?? label, cancel: t('common.cancel'), danger: true })) await remove.run();
		}
	};
}
