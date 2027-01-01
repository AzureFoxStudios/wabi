import { addMediaAlbumItem, deleteMediaAlbumItem, listMediaAlbumItems, setMediaAlbumItemSpoiler, setMediaAlbumItemWords, type MediaAlbumItem } from '$lib/api';
import { getAuthToken } from '$lib/authSession';
import { plainUploadUrl } from '$lib/fileLinks/uploadLinks';
import { uploadAlbumFile, type UploadedAlbumFile } from './mediaAlbumUpload';

/** The status a failed request ended with; undefined when no answer came. */
export const statusOf = (error: unknown): number | undefined => (error as { status?: number } | null)?.status;
/** The server itself said no. Anything else may have been done all the same, and only the answer got lost. */
export const answered = (error: unknown): boolean => {
	const status = statusOf(error) ?? 0;
	return status >= 400 && status < 500;
};

/** A file the server has, and how far it is on its way into an album. */
export interface Arrived {
	upload: UploadedAlbumFile;
	/** The album that was asked to take it in. Its answer can get lost after it did. */
	askedIn: number | null;
}

export interface AlbumEntryWish {
	mime?: string | null;
	caption?: string;
	spoiler?: boolean;
	/** Asked between the steps: whoever wanted this is still here, on the same server and account. */
	isCurrent?: () => boolean;
	/** It went up for a message already. */
	arrived?: Arrived;
	/** The member's Stop, while the server has no time for it. */
	signal?: AbortSignal;
}

const entryOf = async (token: string, album: number, address: string) =>
	(await listMediaAlbumItems(token, album, 500)).items.find((item) => plainUploadUrl(item.attachmentUrl) === address);

/** Puts files into albums. A second try sends nothing the server has already, and adds it only once. */
export function albumUploads() {
	let arrived = new WeakMap<File, Arrived>();
	/** Ends the requests of an upload that was left behind, also one that hangs. */
	let leaving = new AbortController();

	async function put(channelId: string, albumId: number, file: File, wish: AlbumEntryWish = {}): Promise<MediaAlbumItem> {
		const isCurrent = wish.isCurrent ?? (() => true);
		const there: Arrived = wish.arrived ?? arrived.get(file) ?? { upload: await uploadAlbumFile(channelId, file, isCurrent, leaving.signal), askedIn: null };
		arrived.set(file, there);
		// Sending can take longer than a sign-in lasts.
		const token = getAuthToken();
		if (!token || !isCurrent()) throw new Error(`Uploaded ${file.name}, but nobody waits for it any more; it is in no album`);
		const address = plainUploadUrl(there.upload.fileUrl);
		const entryIn = (album: number) => entryOf(token, album, address);
		if (there.askedIn !== null) {
			const before = await entryIn(there.askedIn).catch((error) => {
				if (statusOf(error) === 404) return undefined; // that album is gone, and what was in it too
				throw error;
			});
			if (before) {
				// The cover first: it must not wait for the words.
				const entry = await done(file, before, token, wish, entryIn);
				if (wish.caption === undefined || wish.caption.trim() === (entry.caption ?? '').trim() || !isCurrent()) return entry;
				// It went in with the caption of the first try.
				return setMediaAlbumItemWords(token, entry.albumId, entry.id, { name: entry.attachmentName, caption: wish.caption.trim() || null }).catch((error) => {
					if ([404, 405].includes(statusOf(error) ?? 0)) return entry; // a server from before words could be changed
					arrived.set(file, there); // so that another try finds it again
					throw error;
				});
			}
			if (!isCurrent()) throw new Error('Stopped: they went elsewhere');
		}
		there.askedIn = albumId;
		try {
			return await done(file, await addMediaAlbumItem(token, albumId, {
				attachmentUrl: there.upload.fileUrl,
				attachmentName: there.upload.fileName,
				attachmentSize: there.upload.fileSize,
				attachmentMime: wish.mime === undefined ? there.upload.mimeType : wish.mime,
				...(wish.caption ? { caption: wish.caption } : {}),
				...(wish.spoiler ? { spoiler: true } : {})
			}, { isCurrent, signal: wish.signal }), token, wish, entryIn);
		} catch (error) {
			// Look before saying that it failed.
			const entry = answered(error) || !isCurrent() ? undefined : await entryIn(albumId).catch(() => undefined);
			if (!entry) throw error;
			return done(file, entry, token, wish, entryIn);
		}
	}
	/** It is in. Found there instead of answered, it may lie bare although a cover was wished for: better no picture than that. */
	async function done(file: File, entry: MediaAlbumItem, token: string, wish: AlbumEntryWish, entryIn: (album: number) => Promise<MediaAlbumItem | undefined>): Promise<MediaAlbumItem> {
		if (wish.spoiler && !entry.spoiler) {
			// The key in hand is for the server this began on.
			const stillHere = () => { if (wish.isCurrent?.() === false) throw new Error('Stopped: they went elsewhere'); };
			stillHere();
			try {
				entry = await setMediaAlbumItemSpoiler(token, entry.albumId, entry.id, true);
			} catch (error) {
				stillHere();
				// Without an answer it can be covered all the same. When nobody can look, the next try does.
				const now = answered(error) ? entry : await entryIn(entry.albumId);
				if (!now?.spoiler) {
					stillHere();
					if (now) await deleteMediaAlbumItem(token, now.albumId, now.id);
					throw error;
				}
				entry = now;
			}
		}
		arrived.delete(file);
		return entry;
	}

	/** Takes an earlier copy out of an album. */
	async function takeOut(albumId: number, fileUrl: string, isCurrent: () => boolean = () => true): Promise<void> {
		const token = getAuthToken();
		const stillHere = () => { if (!token || !isCurrent()) throw new Error('Stopped: they went elsewhere'); };
		stillHere();
		try {
			const entry = await entryOf(token, albumId, plainUploadUrl(fileUrl));
			stillHere();
			if (entry) await deleteMediaAlbumItem(token, albumId, entry.id);
		} catch (error) {
			// Somebody else took it out, or the server does not allow it. Without an answer the next try looks again.
			if (!answered(error)) throw error;
			console.warn('[albums] the earlier copy stays where it is', error);
		}
	}

	return {
		put,
		takeOut,
		/** They left, or are on another server or account: what is on its way stops, and what arrived before is not there. */
		forget: () => {
			leaving.abort();
			leaving = new AbortController();
			arrived = new WeakMap();
		}
	};
}

/** One for all pages of albums: a file that did not get in knows how far it came, also when its page was closed meanwhile. */
export const pageUploads = albumUploads();
