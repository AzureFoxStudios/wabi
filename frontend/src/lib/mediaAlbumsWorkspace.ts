import { writable } from 'svelte/store';
import { mobileTabQueue } from '$lib/mobileTabQueue';

export const MEDIA_ALBUMS_ADDON_ID = 'media-albums';

/** The room the Media page was opened from ("Open Album" in a chat). Empty: it follows the stage. */
export const mediaAlbumsRoom = writable('');

export function openMediaAlbumsSurface(channelId: string | null | undefined): void {
	mediaAlbumsRoom.set(channelId || '');
	mobileTabQueue.openAddonTab(MEDIA_ALBUMS_ADDON_ID);
}
