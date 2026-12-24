/**
 * Links to one message ("Copy message link"): `…#channel/<room>/message/<message>`.
 * Opening one opens the room and brings the message on screen, however old it is.
 */
import { get } from 'svelte/store';
import { _ } from './i18n';
import { toast } from './toast';
import { channels } from './channelStore';
import { openChannel } from './channelNavigation';
import { isPrivateConversationType } from './privacy/privacyState';
import { isTextLikeChannelType } from './channelTypes';
import { isLiveRetention } from '../../../shared/messageRetention.js';
import { onMessageMissing, showMessage } from './messagePagination';
import { connected } from './socketConnection';

export function messageLink(page: { origin: string; pathname: string }, channelId: string, messageId: string): string {
	return `${page.origin}${page.pathname}#channel/${encodeURIComponent(channelId)}/message/${encodeURIComponent(messageId)}`;
}

/** The room and message a link's fragment names. */
export function readMessageLink(hash: string): { channelId: string; messageId: string } | null {
	const found = /^#channel\/([^/]+)\/message\/([^/]+)$/.exec(hash);
	if (!found) return null;
	try { return { channelId: decodeURIComponent(found[1]), messageId: decodeURIComponent(found[2]) }; }
	catch { return null; }
}

export function openMessage(channelId: string, messageId: string): void {
	const room = get(channels).find((channel) => channel.id === channelId);
	if (!room) { toast(get(_)('messages.jump.no_room')); return; }
	openChannel(channelId);
	const pages = isPrivateConversationType(room.type) || isTextLikeChannelType(room.type);
	if (!pages || isLiveRetention(room.autoDeleteAfter)) return;
	showMessage(channelId, messageId);
}

/** Open message links pressed in the app, and the one the page was opened with. */
export function startMessageLinks(): () => void {
	const stops: (() => void)[] = [];
	stops.push(onMessageMissing((reason, channelId, messageId) => {
		if (reason !== 'failed') toast(get(_)(`messages.jump.${reason}`));
		else toast(get(_)('messages.jump.failed'), { tone: 'error', action: get(_)('messages.pagination.try_again'), onAction: () => showMessage(channelId, messageId) });
	}));

	const openFromAddress = () => {
		const target = readMessageLink(window.location.hash);
		if (!target) return;
		// Once: a reload later must not throw the reader back here.
		window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
		const ready = () => get(connected) && get(channels).length > 0;
		if (ready()) { openMessage(target.channelId, target.messageId); return; }
		let unsubscribe = () => {};
		let done = false;
		const look = () => {
			if (done || !ready()) return;
			done = true;
			// After the start-up of the connection has put its own room on screen.
			setTimeout(() => { unsubscribe(); openMessage(target.channelId, target.messageId); }, 0);
		};
		unsubscribe = channels.subscribe(look);
		stops.push(() => { done = true; unsubscribe(); });
	};
	const onClick = (event: MouseEvent) => {
		if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
		const link = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
		if (!link || link.origin !== window.location.origin || link.pathname !== window.location.pathname) return;
		const target = readMessageLink(link.hash);
		if (!target) return;
		event.preventDefault();
		openMessage(target.channelId, target.messageId);
	};
	openFromAddress();
	window.addEventListener('hashchange', openFromAddress);
	document.addEventListener('click', onClick);
	stops.push(() => { window.removeEventListener('hashchange', openFromAddress); document.removeEventListener('click', onClick); });
	return () => { for (const stop of stops) stop(); };
}
