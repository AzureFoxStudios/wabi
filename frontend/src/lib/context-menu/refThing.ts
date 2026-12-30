/** What every thing with a reference can do: a wiki page, a forum thread, a gallery work, a place. */
import type { ObjectRefRecord } from '$lib/objectRefRegistry';
import { buildShareRefText } from '$lib/shareToChannel';
import { openShareModal } from '$lib/shareStore';
import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { copyWords } from './thingActs';
import type { ThingActions } from './thingItems';
import { refLink } from './thingLinks';

/** Kinds whose address opens the thing. The link of another kind can be copied, but gets no new tab. */
const OPENS: ReadonlySet<ObjectRefRecord['kind']> = new Set(['wiki_page']);

export const refHref = (record: ObjectRefRecord): string | undefined => (OPENS.has(record.kind) && refLink(record)) || undefined;

export function refActions(record: ObjectRefRecord): Pick<ThingActions, 'href' | 'copyLink' | 'share'> {
	return {
		href: refHref(record),
		copyLink: refLink(record),
		share: { label: get(_)('thing_menu.share_to_room'), run: () => openShareModal(record) }
	};
}

/** `^wiki/slug`, to write it into a message. Belongs to the thing's own entries. */
export const refEntry = (record: ObjectRefRecord): MenuEntry => ({
	id: 'copy-ref',
	label: get(_)('thing_menu.copy_ref'),
	icon: 'copy',
	onSelect: () => void copyWords(buildShareRefText(record), get(_)('thing_menu.text_copied'))
});
