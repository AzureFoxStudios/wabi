/** The menu that is open now, for the one host that shows it. `thing.ts` explains the rest. */
import { writable } from 'svelte/store';
import type { MenuAnchor } from '$lib/components/context-menu/ContextMenu.svelte';
import { thingWorld } from './thingActs';
import { buildThingMenu, type ThingActions } from './thingItems';
import type { ThingKind } from './things';

export interface Thing {
	kind: ThingKind;
	/** Its name, shown on top of the menu on a phone and read out everywhere. */
	title: string;
	actions: () => ThingActions;
}

export interface OpenThing {
	title: string;
	items: ReturnType<typeof buildThingMenu>;
	x: number;
	y: number;
	anchor: MenuAnchor | null;
	align: 'start' | 'end';
	/** Gets the focus back when the menu closes. */
	from: HTMLElement | null;
	/** The thing itself, or its dots. */
	over: HTMLElement | null;
}

export const openThing = writable<OpenThing | null>(null);

type Where = { x: number; y: number } | { below: HTMLElement; align?: 'start' | 'end' };

export function showThingMenu(thing: Thing, where: Where, from: HTMLElement | null = null, node: HTMLElement | null = null): boolean {
	const items = buildThingMenu(thing.actions(), thingWorld());
	if (!items.length) return false;
	const below = 'below' in where ? where.below : null;
	const box = below?.getBoundingClientRect();
	openThing.set({
		title: thing.title,
		items,
		x: 'x' in where ? where.x : 0,
		y: 'y' in where ? where.y : 0,
		anchor: box ? { left: box.left, top: box.top, right: box.right, bottom: box.bottom } : null,
		align: ('align' in where && where.align) || 'start',
		from: from ?? below,
		over: node ?? below
	});
	return true;
}

/** What the wheel button and Ctrl do with a thing that can stand in a tab of its own. */
export function openInNewTab(thing: Thing): boolean {
	const world = thingWorld();
	const { href, newTab } = thing.actions();
	const address = href && world.outside(href);
	if (address) world.newTab(address);
	else if (newTab && !href && !world.desktop) newTab();
	else return false;
	return true;
}

export const closeThingMenu = (): void => openThing.set(null);
