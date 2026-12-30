/** The menu of a picture or a file that somebody put on the server, wherever one is shown. */
import { openUploadAndTell } from '$lib/openUpload';
import { mediaUrl } from '$lib/mediaUrl';
import { showsInTab, openInTab } from '$lib/fileLinks/takeFile';
import { canCopyPicture, copyPicture, downloadStored, shareFile, storedFile } from './thingActs';
import type { Thing } from './openThing';
import type { ThingActions } from './thingItems';

export function pictureThing({ title, url, sealed, open, more }: {
	/** Its real file name where there is one: the download gets it. */
	title: string;
	url: string;
	sealed?: Parameters<typeof storedFile>[1];
	open?: () => void;
	/** What this picture has besides, such as edit, delete or an address. */
	more?: () => ThingActions;
}): Thing {
	const bytes = () => storedFile(url, sealed);
	return {
		kind: 'picture',
		title,
		actions: () => ({
			open,
			// Not a sealed one, and not one whose address is the picture itself: a browser opens none of those.
			newTab: !sealed && showsInTab(url) ? () => openInTab(url) : undefined,
			copyPicture: canCopyPicture() ? () => copyPicture(bytes) : undefined,
			share: shareFile(title, bytes),
			download: () => downloadStored(title, url, sealed),
			...more?.()
		})
	};
}

export function uploadThing(name: string, url: string): Thing {
	const bytes = () => storedFile(url);
	return {
		kind: 'file',
		title: name,
		actions: () => ({
			open: () => openUploadAndTell(mediaUrl(url), { name }),
			share: shareFile(name, bytes),
			download: () => downloadStored(name, url)
		})
	};
}
