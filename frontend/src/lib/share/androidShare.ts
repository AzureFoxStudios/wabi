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

async function ask<T>(command: string, args?: Record<string, unknown>): Promise<T> {
	const { invoke } = await import('@tauri-apps/api/core');
	return invoke<T>(command, args);
}

async function readFiles(item: NativeItem): Promise<File[]> {
	const files: File[] = [];
	for (const file of item.files) {
		const parts: Blob[] = [];
		for (let offset = 0; offset < file.size; ) {
			const piece = new Uint8Array(await ask<ArrayBuffer>('phone_staged_read', { id: item.id, index: file.index, offset, length: PIECE }));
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
	const { items, lost } = await ask<{ items: NativeItem[]; lost: number }>('phone_share_waiting');
	let failed = lost;
	for (const item of items) {
		try {
			await keep({ id: item.id, at: item.at, title: item.title, text: item.text, url: '', files: await readFiles(item), left: item.left });
		} catch {
			failed += 1;
		} finally {
			await ask('phone_staged_drop', { id: item.id });
		}
	}
	return { taken: items.length - (failed - lost), lost: failed };
}

/** The phone's photo picker: pictures and videos in the order they were picked; empty when cancelled. */
export async function pickAndroidMedia(max: number): Promise<{ files: File[]; left: string[] }> {
	const item = await ask<NativeItem | null>('phone_media_pick', { max });
	if (!item) return { files: [], left: [] };
	try {
		return { files: await readFiles(item), left: item.left };
	} finally {
		await ask('phone_staged_drop', { id: item.id });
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

/** Open the phone's share sheet. It does not tell whether an app was chosen. */
export async function openAndroidShareSheet(what: { text?: string; files?: File[] }): Promise<void> {
	const id = await ask<string>('phone_share_begin');
	const files: { name: string; mime: string }[] = [];
	for (const [index, file] of (what.files ?? []).entries()) {
		for (let offset = 0; offset === 0 || offset < file.size; offset += PIECE) {
			await ask('phone_share_add', { id, index, data: await base64(file.slice(offset, offset + PIECE)) });
		}
		files.push({ name: file.name, mime: file.type });
	}
	await ask('phone_share_open', { id, text: what.text ?? '', files });
}
