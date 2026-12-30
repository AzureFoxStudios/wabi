/**
 * Give something from Wabi to another app through the phone's share sheet.
 *
 * What leaves is the thing itself: the words, the outside address, or the file's bytes. Never an
 * address of a file on this server: a signed one is a key that opens the file for whoever holds
 * it (fileLinks/uploadLinks.ts).
 */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { toast } from '$lib/toast';
import { confirmAction } from '$lib/confirm';
import type { Message } from '$lib/socket-types';
import { getServerUrl } from '$lib/serverUrl';
import { getMessageAttachmentActionItems, selectAttachmentActionItems } from '$lib/components/message/messageAttachmentActions';
import { isAndroidApp, openAndroidShareSheet } from './androidShare';

/** `link`: Wabi's own address of the message, said instead of a file address in its words. */
export interface ShareOut { link?: string; text?: string; url?: string; files?: File[] }
export type ShareOutcome = 'shared' | 'cancelled' | 'copied' | 'saved' | 'failed';

export interface ShareOutParts {
	/** Opens the share sheet; null where there is none. */
	open: ((what: ShareOut) => Promise<void>) | null;
	/** The browser wants a fresh press after a long download: ask for one. */
	askAgain: () => Promise<boolean>;
	copy: (text: string) => Promise<void>;
	/** Null in the Android app: a download opens the share sheet there, which has just failed. */
	save: ((file: File) => void) | null;
}

function webShare(): ShareOutParts['open'] {
	if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return null;
	return (what) => {
		if (what.files?.length && !navigator.canShare?.({ files: what.files })) return Promise.reject(new TypeError('No files here'));
		return navigator.share(what);
	};
}

export const hasShareSheet = (): boolean => isAndroidApp() || webShare() !== null;

function saveFile(file: File): void {
	const url = URL.createObjectURL(file);
	const link = document.createElement('a');
	link.href = url;
	link.download = file.name;
	document.body.appendChild(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const realParts = (): ShareOutParts => ({
	open: isAndroidApp()
		? ({ text, url, files }) => openAndroidShareSheet({ text: [text, url].filter(Boolean).join('\n'), files })
		: webShare(),
	askAgain: () => {
		const t = get(_);
		return confirmAction({ title: t('phone_share.ready_title'), body: t('phone_share.ready_body'), confirm: t('channel_picker.share'), cancel: t('common.cancel') });
	},
	copy: (text) => navigator.clipboard.writeText(text),
	save: isAndroidApp() ? null : saveFile
});

const named = (error: unknown, name: string): boolean => (error as { name?: string } | null)?.name === name;

/** What may leave: file addresses of the server lose their key, and never go as the address. */
export function leavable(what: ShareOut): ShareOut {
	const out: ShareOut = {};
	const text = (what.text ?? '').replace(/[^\s"'<>()[\]]*\/uploads\/[^\s"'<>()[\]]+/g, (address) => (isUploadAddress(address) ? (what.link ?? '') : address)).trim();
	if (text) out.text = text;
	if (what.url && !isUploadAddress(what.url)) out.url = what.url;
	if (what.files?.length) out.files = what.files;
	return out;
}

function isUploadAddress(url: string): boolean {
	try {
		// Only at the root, as Wabi has them: other sites keep pages under `/something/uploads/`.
		return decodeURIComponent(new URL(url, 'https://wabi.invalid').pathname).startsWith('/uploads/');
	} catch {
		return true;
	}
}

export async function shareOut(given: ShareOut, parts: ShareOutParts = realParts()): Promise<ShareOutcome> {
	const what = leavable(given);
	if (!what.text && !what.url && !what.files) return 'failed';
	if (parts.open) {
		try {
			await parts.open(what);
			return 'shared';
		} catch (error) {
			if (named(error, 'AbortError')) return 'cancelled';
			if (named(error, 'NotAllowedError')) {
				if (!(await parts.askAgain())) return 'cancelled';
				try {
					await parts.open(what);
					return 'shared';
				} catch (again) {
					if (named(again, 'AbortError')) return 'cancelled';
				}
			}
		}
	}
	// No share sheet, or it does not take this kind of file: the next best thing, and say so.
	try {
		if (what.files) {
			if (!parts.save) return 'failed';
			what.files.forEach(parts.save);
			return 'saved';
		}
		await parts.copy([what.text, what.url].filter(Boolean).join('\n'));
		return 'copied';
	} catch {
		return 'failed';
	}
}

/** `shareOut`, and a word about it when it was not simply shared or cancelled. */
export async function shareOutAndSay(what: ShareOut): Promise<void> {
	const outcome = await shareOut(what);
	const t = get(_);
	if (outcome === 'saved') toast(t('phone_share.saved_instead'));
	if (outcome === 'copied') toast(t('phone_share.copied_instead'));
	if (outcome === 'failed') toast(t('phone_share.failed'), { tone: 'error' });
}

/** The words, address or files of one message. Files are fetched, and decrypted here if need be. */
export async function shareMessage(message: Message, channelId: string): Promise<void> {
	const items = getMessageAttachmentActionItems(message);
	if (!items.length) {
		const { messageLink } = await import('$lib/messageLinks');
		await shareOutAndSay(message.gifUrl ? { url: message.gifUrl } : { text: message.text, link: messageLink({ origin: getServerUrl(), pathname: '/' }, channelId, message.id) });
		return;
	}
	const chosen = await selectAttachmentActionItems(items);
	if (!chosen?.length) return;
	const t = get(_);
	const busy = toast(t('phone_share.getting_ready'), { timeout: 60_000 });
	const files: File[] = [];
	try {
		const [{ resolveAttachmentUrl }, { fetchUpload }] = await Promise.all([import('$lib/privacy/remoteMedia'), import('$lib/fileLinks/fetchSigned')]);
		for (const item of chosen) {
			const response = await fetchUpload(resolveAttachmentUrl(item.fileUrl).url);
			if (!response.ok) throw new Error(`File not available (${response.status})`);
			let blob = await response.blob();
			if (item.attachmentEncryption) blob = await (await import('$lib/e2ee')).decryptAttachmentBlob(channelId, blob, item.attachmentEncryption);
			files.push(new File([blob], item.fileName, { type: blob.type }));
		}
	} catch (error) {
		console.warn('[share] the file could not be read:', error);
		toast(t('phone_share.file_failed'), { tone: 'error' });
		return;
	} finally {
		busy.dismiss();
	}
	await shareOutAndSay({ files });
}
