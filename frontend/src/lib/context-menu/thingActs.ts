/** What the entries of a thing's menu really do. Each of them says so when it did not work. */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { toast } from '$lib/toast';
import { confirmAction } from '$lib/confirm';
import { isTauriRuntime } from '$lib/tauri-platform';
import { closedToOthers } from '$lib/tunnelDoor';
import { addressForBrowser } from '$lib/tailcatConnection';
import { hasShareSheet, shareOutAndSay } from '$lib/share/shareOut';
import type { Act, ThingWorld } from './thingItems';

const say = (key: string): void => void toast(get(_)(key), { tone: 'error' });

/** Pages of a server on plain http, as in a home network, get no clipboard from the browser. */
export async function putInClipboard(words: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(words);
		return true;
	} catch {
		const before = document.activeElement;
		const field = document.createElement('textarea');
		field.value = words;
		field.readOnly = true; // no keyboard comes up on a phone
		field.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;font-size:16px';
		document.body.append(field);
		try {
			field.select();
			field.setSelectionRange(0, words.length); // an iPhone selects nothing with select() alone
			return document.execCommand('copy');
		} catch {
			return false;
		} finally {
			field.remove();
			if (before instanceof HTMLElement) before.focus({ preventScroll: true });
		}
	}
}

export async function copyWords(what: string | (() => string | Promise<string>), said: string): Promise<void> {
	try {
		const words = typeof what === 'string' ? what : await what();
		if (await putInClipboard(words)) return void toast(said);
	} catch (error) {
		console.warn('[thing] copy failed', error);
	}
	say('thing_menu.copy_failed');
}

const ENDINGS: Record<string, string> = {
	'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/svg+xml': 'svg'
};
/** A title as a file name: without the characters Windows refuses, and with an ending for a picture that has none. */
export function fileName(title: string, type = ''): string {
	const name = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim().replace(/^\.+|[. ]+$/g, '') || 'file';
	return ENDINGS[type] && !/\.[a-z0-9]{2,5}$/i.test(name) ? `${name}.${ENDINGS[type]}` : name;
}

/** A picture that is kept in the page itself. */
function insideBytes(url: string): Blob {
	const [head, body] = [url.slice(5, url.indexOf(',')), url.slice(url.indexOf(',') + 1)];
	const raw = head.endsWith(';base64') ? atob(body) : decodeURIComponent(body);
	return new Blob([Uint8Array.from(raw, (letter) => letter.charCodeAt(0))], { type: head.split(';')[0] });
}

/**
 * Save a thing under its real name. `bytes` fetches it, opened where the room is encrypted. The desktop
 * app asks where to; a browser shows the download itself.
 */
export async function downloadThing(name: string, bytes: () => Blob | Promise<Blob>): Promise<boolean> {
	try {
		const { saveToComputer } = await import('$lib/workspaces/fileExport');
		const blob = await bytes();
		const phase = await saveToComputer(fileName(name, blob.type), blob);
		if (phase === 'error' || phase === 'uncertain') throw new Error(phase);
		if (phase === 'saved') toast(get(_)('outside_link.file_saved'));
		return phase !== 'cancelled';
	} catch (error) {
		console.warn('[thing] download failed', error);
		say('thing_menu.download_failed');
		return false;
	}
}

/** The bytes of a stored file, through its signed link, and opened when it came sealed. */
export async function storedFile(url: string, sealed?: { channelId: string; encryption: Parameters<typeof import('$lib/e2ee')['decryptAttachmentBlob']>[2] } | null): Promise<Blob> {
	if (url.startsWith('data:')) return insideBytes(url);
	if (url.startsWith('blob:')) return (await fetch(url)).blob();
	const [{ resolveAttachmentUrl }, { fetchUpload }] = await Promise.all([import('$lib/privacy/remoteMedia'), import('$lib/fileLinks/fetchSigned')]);
	const response = await fetchUpload(resolveAttachmentUrl(url).url);
	if (!response.ok) throw new Error(`File not available (${response.status})`);
	const blob = await response.blob();
	return sealed ? (await import('$lib/e2ee')).decryptAttachmentBlob(sealed.channelId, blob, sealed.encryption) : blob;
}

/** Hand a file to another app: only where there is a share sheet, elsewhere the entry stays away. */
export function shareFile(name: string, bytes: () => Blob | Promise<Blob>): Act | undefined {
	if (!hasShareSheet()) return undefined;
	return async () => {
		try {
			const blob = await bytes();
			await shareOutAndSay({ files: [new File([blob], fileName(name, blob.type), { type: blob.type })] });
		} catch (error) {
			console.warn('[thing] share failed', error);
			say('phone_share.file_failed');
		}
	};
}

/** Browsers take only PNG into the clipboard, so any other picture is drawn once. */
async function asPng(blob: Blob): Promise<Blob> {
	if (blob.type === 'image/png') return blob;
	const picture = await createImageBitmap(blob);
	const canvas = document.createElement('canvas');
	canvas.width = picture.width;
	canvas.height = picture.height;
	canvas.getContext('2d')!.drawImage(picture, 0, 0);
	return new Promise((resolve, reject) => canvas.toBlob((png) => (png ? resolve(png) : reject(new Error('no picture'))), 'image/png'));
}

/** False on plain http: there a browser lets no page put a picture into the clipboard. */
export const canCopyPicture = (): boolean => typeof ClipboardItem !== 'undefined' && !!navigator.clipboard?.write;

export async function copyPicture(bytes: () => Blob | Promise<Blob>): Promise<void> {
	try {
		// The promise goes in as it is: Safari forgets the press while a picture is on its way.
		await navigator.clipboard.write([new ClipboardItem({ 'image/png': Promise.resolve(bytes()).then(asPng) })]);
		toast(get(_)('thing_menu.picture_copied'));
	} catch (error) {
		console.warn('[thing] copy picture failed', error);
		say('thing_menu.copy_failed');
	}
}

export function thingWorld(): ThingWorld {
	const desktop = isTauriRuntime();
	return {
		t: get(_),
		desktop,
		outside: (href) => {
			const address = desktop ? addressForBrowser(href) : href;
			return desktop && closedToOthers(address) ? null : address;
		},
		// In the app `window.open` hands a web address to the person's browser (outsideLinks.ts).
		newTab: (href) => void window.open(href, '_blank', 'noopener'),
		copy: copyWords,
		ask: confirmAction
	};
}
