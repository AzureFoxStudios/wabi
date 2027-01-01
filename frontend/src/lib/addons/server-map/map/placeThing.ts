/** The menu of a place, in the list and on top of the open one. */
import type { Thing } from '$lib/context-menu/openThing';
import { refActions, refEntry } from '$lib/context-menu/refThing';
import type { PlaceRecord } from '$lib/placeRegistry';

export function placeThing(place: PlaceRecord, { open, edit, remove }: { open: () => unknown; edit?: () => unknown; remove?: () => unknown }): Thing {
	const record = { kind: 'place' as const, id: place.id, slug: place.slug, title: place.name, channelId: '' };
	return {
		kind: 'place',
		title: place.name,
		actions: () => ({
			open,
			...refActions(record),
			edit,
			own: [refEntry(record)],
			remove: remove ? { asks: 'itself', run: remove } : undefined
		})
	};
}
