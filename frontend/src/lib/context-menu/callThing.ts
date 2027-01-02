/** Somebody in a call, or the screen they show: the same menu on every tile, large or small. */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { personById } from '$lib/callPeople';
import { currentUser, serverMembers, users } from '$lib/presenceIdentity';
import type { Thing } from './openThing';

export const callThing = ({ title, userId, pin, open, tile }: {
	title: string;
	/** `user-2` as in the lists of a call, or `local` for this person. */
	userId: string;
	pin?: { pinned: boolean; run: () => void };
	open?: () => void;
	tile?: {
		biggest: boolean;
		filled: boolean;
		camera: boolean;
		whole: boolean;
		canSame: boolean;
		pick: () => void;
		fill: () => void;
		wholePicture: () => void;
		same: () => void;
		move?: () => void;
	};
}): Thing => ({
	kind: 'call_tile',
	title,
	actions: () => {
		const t = get(_);
		const me = get(currentUser);
		const person = userId === 'local' ? me : personById([...(me ? [me] : []), ...get(users), ...get(serverMembers)], userId);
		const own = [
			...(tile ? [
				{ id: 'biggest', label: t(tile.biggest ? 'call_tile.make_smaller' : 'call_tile.make_biggest'), onSelect: tile.pick },
				{ id: 'fill', label: t(tile.filled ? 'call_tile.leave_window' : 'call_tile.fill_window'), onSelect: tile.fill },
				...(tile.camera ? [{ id: 'whole', label: t(tile.whole ? 'call_tile.fill_tile' : 'call_tile.show_all'), onSelect: tile.wholePicture }] : []),
				...(tile.canSame ? [{ id: 'same', label: t('call_tile.same_size'), onSelect: tile.same }] : []),
				...(tile.move ? [{ id: 'move', label: t('call_tile.move'), onSelect: tile.move }] : [])
			] : []),
			...(person ? [{ id: 'profile', label: t('profile_card.view_profile'), icon: 'user' as const, onSelect: () => void import('$lib/profilePanelNavigation').then(({ openProfilePanel }) => openProfilePanel(person)) }] : [])
		];
		return {
			open: open && { run: open, label: t('calls.strip_open') },
			pin: pin && { ...pin, label: t(pin.pinned ? 'call_tile.unpin_tile' : 'call_tile.pin_tile') },
			own
		};
	}
});
