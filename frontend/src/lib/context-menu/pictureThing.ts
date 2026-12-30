/** The menu of a picture, wherever one is shown. */
import { canCopyPicture, copyPicture, downloadThing, shareFile, storedFile } from './thingActs';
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
			copyPicture: canCopyPicture() ? () => copyPicture(bytes) : undefined,
			share: shareFile(title, bytes),
			download: () => downloadThing(title, bytes),
			...more?.()
		})
	};
}
