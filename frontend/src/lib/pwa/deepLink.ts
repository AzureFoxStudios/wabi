/**
 * Deep-link targets from push notifications / notification clicks.
 */
import { galleryNavigation, loreLineRange, readShareLink, wikiNavigation } from '$lib/forumReferences';
import { channels, currentChannel } from '$lib/channelStore';
import { latestLink, nextLink } from '$lib/linkTurn';
import { get } from 'svelte/store';
import { getServerUrl, serverOfPage } from '$lib/serverUrl';
import { homePath } from '$lib/place';
import { navigateToRef } from '$lib/navigateToRef';
import type { OwnKind } from '$lib/pendingNav';
import type { MapSpot } from '$lib/mapSpot';
import { browser } from '$app/environment';
import { layoutStore } from '$lib/layoutStore';
import { joinChannel } from '$lib/socket';
import { putCursorInRoom } from '$lib/cursorInRoom';
import { openChannel } from '$lib/channelNavigation';
import { noteAskedPlace, whenRoomsAreHere } from '$lib/askedPlace';
import { consumePendingChannelNavigation } from '$lib/pendingServerNavigation';
import { getPlaceById, loadPlaceRegistry, placeRegistryLoaded } from '$lib/placeRegistry';
import { switchToSavedServer } from '$lib/savedServerActions';
import { toast } from '$lib/toast';
import { _ } from '$lib/i18n';

export type WabiNavTarget =
	| { kind: 'gallery_work'; channelId: string; workId: string }
	| { kind: 'forum_post'; channelId: string; postId: string }
	| { kind: 'project_card'; channelId: string; taskId: string }
	| { kind: 'place'; placeId: string }
	| { kind: 'spot'; spot: MapSpot }
	| { kind: 'own'; what: OwnKind; id: string }
	| { kind: 'wiki_page'; channelId: string; pageId: string }
	| { kind: 'lore_file'; channelId: string; filePath: string; lines?: { start: number; end: number } }
	| { kind: 'channel'; channelId: string; messageId?: string }
	| { kind: 'dm'; channelId: string }
	| { kind: 'call'; callId: string }
	| { kind: 'settings'; section?: string }
	| { kind: 'messages' };

export function parseWabiNavFromSearch(search: string): WabiNavTarget | null {
	const q = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
	const kind = q.get('wabiNav');
	if (!kind) return null;
	if (kind === 'gallery_work') return galleryNavigation(q);
	if (kind === 'wiki_page') return wikiNavigation(q);
	if (kind === 'lore_file') { const channelId = q.get('channelId'), filePath = q.get('path'); return channelId && filePath && !filePath.split('/').includes('..') ? {kind, channelId, filePath, ...loreLineRange(q.get('lines'))} : null; }
	if (kind === 'channel') {
		const channelId = q.get('channelId') || q.get('id');
		if (!channelId) return null;
		return { kind: 'channel', channelId, messageId: q.get('messageId') || undefined };
	}
	if (kind === 'dm') {
		const channelId = q.get('channelId') || q.get('id');
		if (!channelId) return null;
		return { kind: 'dm', channelId };
	}
	if (kind === 'call') {
		const callId = q.get('callId') || q.get('id');
		if (!callId) return null;
		return { kind: 'call', callId };
	}
	if (kind === 'settings') return { kind: 'settings', section: q.get('section') || undefined };
	if (kind === 'messages') return { kind: 'messages' };
	return null;
}

export function parseWabiNavFromData(data: Record<string, unknown> | null | undefined): WabiNavTarget | null {
	if (!data || typeof data !== 'object') return null;
	const kind = typeof data.wabiNav === 'string' ? data.wabiNav : typeof data.kind === 'string' ? data.kind : null;
	if (!kind) return null;
	const channelId =
		typeof data.channelId === 'string' ? data.channelId : typeof data.id === 'string' ? data.id : null;
	if (kind === 'channel' && channelId) {
		return {
			kind: 'channel',
			channelId,
			messageId: typeof data.messageId === 'string' ? data.messageId : undefined
		};
	}
	if (kind === 'dm' && channelId) return { kind: 'dm', channelId };
	if (kind === 'call') {
		const callId = typeof data.callId === 'string' ? data.callId : channelId;
		if (!callId) return null;
		return { kind: 'call', callId };
	}
	if (kind === 'settings') {
		return { kind: 'settings', section: typeof data.section === 'string' ? data.section : undefined };
	}
	if (kind === 'messages') return { kind: 'messages' };
	return null;
}

/** What a link can name inside a room, and the kinds of room that show it: its own, or a Project. */
const ROOMS_WITH = {
	gallery_work: ['gallery', 'planning', 'lore'],
	forum_post: ['forum', 'planning', 'lore'],
	wiki_page: ['wiki', 'planning', 'lore'],
	project_card: ['planning', 'lore'],
	lore_file: ['lore']
};
type InsideRoom = Extract<WabiNavTarget, { kind: keyof typeof ROOMS_WITH }>;
const isInsideRoom = (target: WabiNavTarget): target is InsideRoom => target.kind in ROOMS_WITH;

export function applyWabiNavTarget(target: WabiNavTarget): void {
	if (!browser) return;
	if (target.kind === 'place') {
		void openPlace(target).catch(() => {});
		return;
	}
	if (target.kind === 'own' || target.kind === 'spot') {
		void navigateToRef(target).catch(() => {});
		return;
	}
	if (isInsideRoom(target)) {
  // A copied link may arrive before the authenticated channel snapshot.
  const server = getServerUrl();
  let complete = false;
  let stop = () => {};
  stop = channels.subscribe(list => {
   if (complete) return;
   if (getServerUrl() !== server) { complete = true; queueMicrotask(() => stop()); return; }
   if (!list.some(channel => shows(channel, target))) return;
   complete = true;
   queueMicrotask(() => { stop(); if (getServerUrl() === server) void navigateToRef(target).catch(() => {}); });
  });
  return;
 }
	if (target.kind === 'channel') {
		// The same path as a room chosen in the list, so a reconnect stays in this room too.
		openChannel(target.channelId);
		return;
	}
	if (target.kind === 'dm') {
		layoutStore.showMobileChannels.set(false);
		layoutStore.closeRightPanel();
		void joinChannel(target.channelId);
		// Group conversations live in the DM surface too, but they open with
		// their channel object — a push tap must land on the actual group.
		const channel = get(channels).find((entry) => entry.id === target.channelId);
		if (channel && channel.type === 'group') {
			layoutStore.openCenterGroupDm(target.channelId, channel);
		} else {
			layoutStore.openCenterDm(target.channelId, null);
		}
		window.dispatchEvent(
			new CustomEvent('wabi:navigate', { detail: { view: 'dm', channelId: target.channelId } })
		);
		return;
	}
	if (target.kind === 'messages') {
		window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view: 'dm' } }));
		return;
	}
	if (target.kind === 'settings') {
		window.dispatchEvent(
			new CustomEvent('wabi:navigate', { detail: { view: 'settings', section: target.section } })
		);
		return;
	}
	if (target.kind === 'call') {
		window.dispatchEvent(
			new CustomEvent('wabi:navigate', { detail: { view: 'call', callId: target.callId } })
		);
	}
}

/** A place that is no longer there: the map would show another one in its stead. */
async function openPlace(target: Extract<WabiNavTarget, { kind: 'place' }>): Promise<void> {
	const ask = latestLink(), server = getServerUrl();
	// It may be newer than the list that is here.
	if (!getPlaceById(target.placeId)) await loadPlaceRegistry(get(placeRegistryLoaded));
	if (latestLink() !== ask || getServerUrl() !== server) return;
	if (get(placeRegistryLoaded) && !getPlaceById(target.placeId)) toast(get(_)('messages.jump.place_gone'));
	else await navigateToRef(target);
}

let shellReady = false;
/** Asked for before the app was there, with the server it is about: they may choose another one before signing in. */
let waiting: { target: WabiNavTarget; server: string } | null = null;

/** Go to a place now, or as soon as the app is there to show it; the last one asked for wins. */
export function askForPlace(target: WabiNavTarget): void {
	noteAskedPlace();
	nextLink();
	if (!shellReady) waiting = { target, server: getServerUrl() };
	// A message can come from a room so new that the list lacks it; what a link names is in a listed one.
	else if (isInsideRoom(target) && !hasRoom(target)) void lookFurther(target);
	else applyWabiNavTarget(target);
}

/** The room a link names is closed to this account, or shows no such things. */
async function lookFurther(target: WabiNavTarget): Promise<void> {
	if (target.kind === 'gallery_work') {
		// An old link can name the room somebody came from, and not the one the work is in.
		const ask = latestLink(), room = get(currentChannel), server = getServerUrl();
		const { whereNow } = await import('$lib/whereNow');
		const from = whereNow();
		const wentOn = () => whereNow() !== from || latestLink() !== ask || get(currentChannel) !== room || getServerUrl() !== server;
		try {
			const channelId = await (await import('$lib/galleryRef')).findWorkRoom(target.workId);
			if (wentOn()) return;
			if (channelId && hasRoom({ ...target, channelId })) return applyWabiNavTarget({ ...target, channelId });
		} catch {
			if (wentOn()) return;
			toast(get(_)('messages.jump.work_failed'), { tone: 'error' });
			return;
		}
	}
	toast(get(_)('messages.jump.no_room'));
}

const shows = (channel: { id: string; type?: string }, target: InsideRoom): boolean =>
	channel.id === target.channelId && ROOMS_WITH[target.kind].includes(channel.type ?? '');
const hasRoom = (target: WabiNavTarget): boolean =>
	!('channelId' in target) ||
	get(channels).some((channel) => (isInsideRoom(target) ? shows(channel, target) : channel.id === target.channelId));

/** The main screen is there: open what was asked for while it was loading. */
export function startAskedPlaces(): () => void {
	// A room of another saved server, pressed there just before this server was loaded.
	const elsewhere = consumePendingChannelNavigation(getServerUrl());
	if (elsewhere && !waiting) askForPlace({ kind: 'channel', channelId: elsewhere });
	const stop = whenRoomsAreHere(() => {
		shellReady = true;
		const asked = waiting;
		waiting = null;
		if (!asked || asked.server !== getServerUrl()) return;
		const { target } = asked;
		if (!hasRoom(target)) return void lookFurther(target);
		applyWabiNavTarget(target);
		putCursorInRoom();
	});
	document.addEventListener('click', openPressedLink);
	return () => { stop(); document.removeEventListener('click', openPressedLink); shellReady = false; waiting = null; nextLink(); };
}

/** A copied link of this server, pressed in the app, opens here and not in a second copy of the app. */
function openPressedLink(event: MouseEvent): void {
	if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
	const link = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
	if (!link) return;
	const target = readShareLink(new URL(link.href));
	// A spot is the same one everywhere, also when it was sent from an address this device cannot reach.
	if (!target || (target.kind !== 'spot' && link.origin !== new URL(getServerUrl() || window.location.origin).origin)) return;
	event.preventDefault();
	askForPlace(target);
}

/**
 * A copied link names something of the server it was opened at, while another saved one may be in use
 * here. Then this page goes over to its own server, which loads it again and reads the link there.
 */
function isForThisPagesServer(): boolean {
	const own = serverOfPage();
	if (!own || new URL(getServerUrl()).origin === own) return false;
	switchToSavedServer(own, true);
	return true;
}

export function consumeWabiNavFromLocation(): WabiNavTarget | null {
	if (!browser) return null;
	const shared = readShareLink(new URL(window.location.href));
	const target = shared ?? parseWabiNavFromSearch(window.location.search);
	if (!target) return null;
	// Own things lie in this browser, with the server in use. A spot is the same one on every server.
	if ((shared || isInsideRoom(target)) && target.kind !== 'own' && target.kind !== 'spot' && isForThisPagesServer()) return null;
	try {
		const url = new URL(window.location.href);
		if (shared) {
			url.pathname = homePath();
			url.searchParams.delete('ref');
			if (target.kind === 'spot') url.hash = '';
		}
		['wabiNav', 'channelId', 'messageId', 'callId', 'id', 'section', 'path', 'pageId', 'workId'].forEach((k) =>
			url.searchParams.delete(k)
		);
		window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
	} catch {
		/* ignore */
	}
	return target;
}

export function listenForServiceWorkerNavigation(handler: (target: WabiNavTarget) => void): () => void {
	if (!browser || !('serviceWorker' in navigator)) return () => {};
	const onMessage = (event: MessageEvent) => {
		const data = event.data;
		if (!data || data.type !== 'wabi-navigate') return;
		const target = parseWabiNavFromData(data.payload || data);
		if (target) handler(target);
	};
	navigator.serviceWorker.addEventListener('message', onMessage);
	return () => navigator.serviceWorker.removeEventListener('message', onMessage);
}
