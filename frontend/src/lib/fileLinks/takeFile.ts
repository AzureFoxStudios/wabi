/**
 * What a menu offers for a file of a community: a tab of its own, and a copy on this device.
 */
import { isTauriRuntime } from '$lib/tauri-platform';
import { openUploadAndTell } from '$lib/openUpload';
import { isWaiting } from './uploadLinks';
import { shownUrl, signedUploadUrl } from './uploadLinkStore';

/** The app for the computer or the phone has no tabs: nothing there may offer one. */
export const hasTabs = (): boolean => !isTauriRuntime();

/** `address`: a file as it is kept, or a page of Wabi. */
export async function openInTab(address: string): Promise<void> {
	const shown = shownUrl(address);
	// At once if it can be: a browser lets a page open a tab only right after the press.
	window.open(isWaiting(shown) ? await signedUploadUrl(address) : shown, '_blank', 'noopener');
}

/** Whether a file of a server can be a tab by itself. Only pictures: the server locks its files in, and a film or a PDF stays empty then. */
export const showsInTab = (address: string): boolean => /\.(png|apng|jpe?g|jfif|gif|webp|avif|bmp|svg)$/i.test(address.replace(/[?#].*$/, ''));

/** Whether the browser saves a file under this name by itself. It does that only for files of the page's own server. */
const savesItself = (address: string) => !isTauriRuntime() && new URL(address, location.href).origin === location.origin;

/** Put a file on this device under `name`. The browser's own download shows how far it is and goes on when this page is left. */
export async function downloadFile(url: string, name: string): Promise<void> {
	const address = await signedUploadUrl(url);
	if (!savesItself(address)) return openUploadAndTell(url, { save: true, name });
	const link = document.createElement('a');
	link.href = address;
	link.download = name;
	document.body.append(link);
	link.click();
	link.remove();
}

/** Marks a file that is dragged out of Wabi, to a desktop or another program. Dropped on Wabi again it is no new upload. */
const OWN_DRAG = 'application/x-wabi-file';
export function markOwnDrag(event: DragEvent): void {
	// Safari drags a picture or link along only as long as the page adds nothing itself, and until then the list is empty.
	if (event.dataTransfer?.types.length) event.dataTransfer.setData(OWN_DRAG, '');
}
export const isOwnDrag = (event: DragEvent): boolean => event.dataTransfer?.types.includes(OWN_DRAG) ?? false;
