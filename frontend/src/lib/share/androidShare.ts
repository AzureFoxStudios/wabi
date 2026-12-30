/**
 * The Android app's side of sharing (src-tauri/src/phone_share.rs, PhoneSharePlugin.kt). The
 * phone's own photo picker and share sheet need no permission. Files are copied into the app's
 * cache by the native part and read from there in pieces, then deleted.
 */
import { getTauriPlatform, isMainWindow } from '$lib/tauri-platform';
import type { SharedItem } from './sharedInbox';

type NativeFile = { index: number; name: string; mime: string; size: number };
type NativeItem = { id: string; at: number; title: string; text: string; files: NativeFile[]; left: string[] };

/** Bytes per question to the native part. */
const PIECE = 2 * 1024 * 1024;

export const isAndroidApp = (): boolean => getTauriPlatform() === 'android' && isMainWindow();

/** Every command is named where it is called, so nativeCommands.test.ts can check that it exists. */
const tauri = () => import('@tauri-apps/api/core');

async function readFiles(item: NativeItem): Promise<File[]> {
	const files: File[] = [];
	for (const file of item.files) {
		const parts: Blob[] = [];
		for (let offset = 0; offset < file.size; ) {
			const piece = new Uint8Array(await (await tauri()).invoke<ArrayBuffer>('phone_staged_read', { id: item.id, index: file.index, offset, length: PIECE }));
			if (!piece.byteLength) throw new Error('A shared file ended early');
			// A Blob per piece, so the browser may move it out of memory.
			parts.push(new Blob([piece]));
			offset += piece.byteLength;
		}
		files.push(new File(parts, file.name, { type: file.mime, lastModified: item.at }));
	}
	return files;
}

/** Take over what other apps shared since the last look. `keep` stores it; only then is the copy deleted. */
export async function takeAndroidShares(keep: (item: SharedItem) => Promise<unknown>): Promise<{ taken: number; lost: number }> {
	const { items, lost } = await (await tauri()).invoke<{ items: NativeItem[]; lost: number }>('phone_share_waiting');
	let failed = lost;
	for (const item of items) {
		try {
			await keep({ id: item.id, at: item.at, title: item.title, text: item.text, url: '', files: await readFiles(item), left: item.left });
		} catch {
			failed += 1;
		} finally {
			await (await tauri()).invoke('phone_staged_drop', { id: item.id });
		}
	}
	return { taken: items.length - (failed - lost), lost: failed };
}

/** The phone's photo picker: pictures and videos in the order they were picked; empty when cancelled. */
export async function pickAndroidMedia(max: number): Promise<{ files: File[]; left: string[] }> {
	const item = await (await tauri()).invoke<NativeItem | null>('phone_media_pick', { max });
	if (!item) return { files: [], left: [] };
	try {
		return { files: await readFiles(item), left: item.left };
	} finally {
		await (await tauri()).invoke('phone_staged_drop', { id: item.id });
	}
}

function base64(piece: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(piece);
	});
}

/** Android opens no window for an app that is not in front, and nobody hears of it. */
function inFront(): Promise<void> {
	if (typeof document === 'undefined' || document.visibilityState !== 'hidden') return Promise.resolve();
	return new Promise((resolve) => {
		const look = () => {
			if (document.visibilityState === 'hidden') return;
			document.removeEventListener('visibilitychange', look);
			resolve();
		};
		document.addEventListener('visibilitychange', look);
	});
}

/** Open the phone's share sheet. It does not tell whether an app was chosen. */
export async function openAndroidShareSheet(what: { text?: string; files?: File[] }): Promise<void> {
	const id = await (await tauri()).invoke<string>('phone_share_begin');
	const files: { name: string; mime: string }[] = [];
	for (const [index, file] of (what.files ?? []).entries()) {
		for (let offset = 0; offset === 0 || offset < file.size; offset += PIECE) {
			await (await tauri()).invoke('phone_share_add', { id, index, data: await base64(file.slice(offset, offset + PIECE)) });
		}
		// Android looks for apps by the bare kind: with "; charset=utf-8" behind it, some that take text are missing.
		files.push({ name: file.name, mime: file.type.split(';')[0].trim() });
	}
	await inFront();
	await (await tauri()).invoke('phone_share_open', { id, text: what.text ?? '', files });
}
