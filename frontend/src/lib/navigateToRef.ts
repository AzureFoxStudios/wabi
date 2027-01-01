import { get } from 'svelte/store';
import { _ } from './i18n';
import { toast } from './toast';
import { channels } from './channelStore';
import { openChannel } from './channelNavigation';
import { objectRefStore } from './objectRefRegistry';
import { openMapSpot, openPreferredMapSurface } from './mapWorkspace';
import { setPendingNav, type NavRef } from './pendingNav';
import { isBookFile } from './bookFile';
import { latestLink, nextLink } from './linkTurn';
import type { ObjectRefKind } from './objectRefRegistry';

export type { NavRef } from './pendingNav';

function resolveObjectRefChannelId(kind: ObjectRefKind, targetId: string): string | undefined {
	const map = get(objectRefStore);
	for (const record of map.values()) {
		if (record.kind === kind && record.id === targetId) {
			return record.channelId || undefined;
		}
	}
	return undefined;
}

/** A link sent by somebody else may point into a room not opened here yet. */
async function findRoom(kind: 'wiki_page' | 'forum_post' | 'gallery_work', id: string): Promise<string | undefined> {
	return (await import('./referenceSources')).findReferenceRoom(kind, id);
}

/** The room of a work that a link names without one. Null when there is none for this account; throws when nobody could say. */
async function findGalleryRoom(workId: string): Promise<string | null> {
	// A work's number names its album, so the server's answer about that album settles it. Without an answer
	// the line is bad, and reading every gallery would only make it worse.
	if (workId.startsWith('album-')) return (await import('./galleryRef')).findWorkRoom(workId);
	return (await findRoom('gallery_work', workId)) ?? null;
}

/** Resolve a channel ref: raw `ch_*` id, or channel name (case-insensitive). */
export function resolveChannelId(ref: string): string | null {
	if (!ref) return null;
	const cleaned = ref.replace(/^#/, '').trim();
	if (!cleaned) return null;
	if (cleaned.startsWith('ch_')) return cleaned;
	const name = cleaned.toLowerCase();
	const list = get(channels);
	const hit = list.find(
		(c) => c.id === cleaned || (c.name && c.name.toLowerCase() === name)
	);
	return hit?.id ?? null;
}

export async function navigateToRef(ref: NavRef): Promise<void> {
	const link = nextLink();
	switch (ref.kind) {
		case 'lore_file':
			if (!get(channels).some(channel => channel.id === ref.channelId && channel.type === 'lore')) throw new Error('Lore project unavailable');
			if (isBookFile(ref.filePath) && !ref.lines) { await (await import('./openBook')).openProjectBook(ref.channelId, ref.filePath); break; }
			setPendingNav(ref); openChannel(ref.channelId); break;
		case 'gallery':
		case 'project_card':
			// Whoever isn't in the room learns nothing about the card.
			if (!get(channels).some((channel) => channel.id === ref.channelId)) { toast(get(_)('messages.jump.no_room')); break; }
			setPendingNav(ref); openChannel(ref.channelId); break;
		case 'own':
			await (await import('./ownThings')).openOwnThing(ref.what, ref.id); break;
		case 'user':
			console.info(`[navigateToRef] User profile not yet implemented for userId: ${ref.userId}`);
			break;
		case 'channel': {
			const id = resolveChannelId(ref.channelId);
			if (id) openChannel(id);
			break;
		}
		case 'spot':
			openMapSpot(ref.spot); break;
		case 'place':
			await openPreferredMapSurface(ref.placeId, {
				layerId: ref.layerId ?? null,
				poiId: ref.poiId ?? null
			});
			break;
		case 'forum_post': {
			const channelId = ref.channelId || resolveObjectRefChannelId('forum_post', ref.postId) || await findRoom('forum_post', ref.postId);
			if (link !== latestLink()) return;
			setPendingNav({ ...ref, channelId });
			if (channelId) openChannel(channelId);
			break;
		}
		case 'wiki_page': {
			const channelId = ref.channelId || resolveObjectRefChannelId('wiki_page', ref.pageId) || await findRoom('wiki_page', ref.pageId);
			if (link !== latestLink()) return;
			setPendingNav({ ...ref, channelId });
			if (channelId) openChannel(channelId);
			break;
		}
		case 'gallery_work': {
			let channelId: string | null | undefined = ref.channelId || resolveObjectRefChannelId('gallery_work', ref.workId);
			if (!channelId) {
				const { whereNow } = await import('./whereNow');
				const from = whereNow();
				let whole = true;
				channelId = await findGalleryRoom(ref.workId).catch(() => { whole = false; return null; });
				// Whoever went somewhere else meanwhile is not pulled away from there.
				if (link !== latestLink() || whereNow() !== from) return;
				if (!channelId) {
					const [{ toast }, { _ }] = await Promise.all([import('./toast'), import('./i18n')]);
					toast(get(_)(whole ? 'messages.jump.no_room' : 'messages.jump.work_failed'), { tone: whole ? 'info' : 'error' });
					return;
				}
			}
			setPendingNav({ ...ref, channelId });
			openChannel(channelId);
			break;
		}
	}
}
