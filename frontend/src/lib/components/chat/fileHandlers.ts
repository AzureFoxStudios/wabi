import type { MediaAlbumScopeType } from '$lib/api';
import { isPrivateConversationType } from '$lib/privacy/privacyState';
import { readSaid } from '$lib/commands/roomCommands';
import { quotedWords } from '$lib/messageQuote';
import { applyChatFilter } from '$lib/chatEnhancements';

export interface FilePreview {
	file: File;
	preview: string;
}

export function buildPreviewEntries(files: File[]): FilePreview[] {
	return files.map((file) => ({
		file,
		preview: URL.createObjectURL(file)
	}));
}

export function revokePreviewUrl(url: string): void {
	if (url) {
		try {
			URL.revokeObjectURL(url);
		} catch {
			// no-op
		}
	}
}

/** The first `maxImages` pictures and every other file, in the order they were chosen. */
export function enforcePreviewBudget(
	previews: FilePreview[],
	files: File[],
	maxImages: number,
	/** So many wait already. They stay, also a photo taken here that came on top: it exists nowhere else. */
	waiting = 0
): { previews: FilePreview[]; files: File[]; dropped: number } {
	let images = 0;
	const kept = previews.filter((entry, at) => {
		if (!entry.file.type.startsWith('image/') || ++images <= maxImages || at < waiting) return true;
		revokePreviewUrl(entry.preview);
		return false;
	});
	const dropped = previews.length - kept.length;
	return dropped ? { previews: kept, files: kept.map((entry) => entry.file), dropped } : { previews, files, dropped };
}

export function formatFileMb(bytes: number): string {
	return (bytes / (1024 * 1024)).toFixed(2);
}

export function isAlbumEligibleFile(file: File): boolean {
	return file.type.startsWith('image/');
}

/** What a new album is called until somebody names it: the room, and the first words that go out beside the files. Covered words, and those the chat filter keeps back, never become a title. */
export function buildDefaultUploadAlbumName(channelName: string | undefined, typed: string, covered = false): string {
	const base = channelName || 'upload';
	const said = readSaid(typed);
	const snippet = covered || said?.spoiler ? '' : quotedWords(applyChatFilter(said?.words ?? typed, 'outgoing').text).trim().slice(0, 40).trim();
	return snippet ? `${base} - ${snippet}` : base;
}

/** The word the server files a room's albums under: 'dm' for every private conversation, groups too. */
export function getMediaAlbumScope(channel: { type?: string | null; id: string } | null | undefined): { scopeType: MediaAlbumScopeType; scopeId: string } | null {
	return channel ? { scopeType: isPrivateConversationType(channel.type) ? 'dm' : 'channel', scopeId: channel.id } : null;
}
