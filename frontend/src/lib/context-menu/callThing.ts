/** Somebody in a call, or the screen they show: the same menu on every tile, large or small. */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { personById } from '$lib/callPeople';
import { currentUser, serverMembers, users } from '$lib/presenceIdentity';
import type { Thing } from './openThing';

export const callThing = ({ title, userId, pin, open }: {
	title: string;
	/** `user-2` as in the lists of a call, or `local` for this person. */
	userId: string;
	pin?: { pinned: boolean; run: () => void };
	open?: () => void;
}): Thing => ({
	kind: 'call_tile',
	title,
	actions: () => {
		const t = get(_);
		const me = get(currentUser);
		const person = userId === 'local' ? me : personById([...(me ? [me] : []), ...get(users), ...get(serverMembers)], userId);
		return {
			open: open && { run: open, label: t('calls.strip_open') },
			pin: pin && { ...pin, label: t(pin.pinned ? 'call_tile.unpin_tile' : 'call_tile.pin_tile') },
			own: person ? [{ id: 'profile', label: t('profile_card.view_profile'), icon: 'user', onSelect: () => void import('$lib/profilePanelNavigation').then(({ openProfilePanel }) => openProfilePanel(person)) }] : []
		};
	}
});
