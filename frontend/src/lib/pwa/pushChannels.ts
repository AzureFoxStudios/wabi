/**
 * pushChannels.ts
 *
 * The channel list behind Settings → Notifications → "Push: Channels".
 *
 * Message push for server channels is opt-in per channel: every channel
 * (text, voice, forum, group …) starts OFF and the user switches on exactly
 * the ones they want. DMs are not part of this list — they follow the
 * account-level "Push: Direct messages" switch — and categories are absent
 * because they hold channels rather than messages. This module keeps the row
 * building pure and testable so the settings component only handles state,
 * joining and saving.
 */
import type { Channel } from '$lib/socket-types';

export type PushChannelRow = {
	id: string;
	label: string;
	/** The channel type, shown as the row's chip: text, voice, group, forum… */
	type: string;
};

/**
 * Channels that can push — everything except DMs (their own account switch)
 * and categories (no messages) — sorted for scanning. Every row starts OFF;
 * a toggle without a working dispatcher would be a lie, and channel message
 * dispatch is wired server-side via PushKind::ChannelMessage.
 */
export function buildPushChannelRows(list: Channel[]): PushChannelRow[] {
	return list
		.filter((channel) => channel.type !== 'dm' && channel.type !== 'category')
		.map((channel) => ({
			id: channel.id,
			label: String(channel.name || '').trim() || channel.id,
			type: String(channel.type || 'channel')
		}))
		.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

/** A folder's channels in the settings list. `id` is null for the ones in no folder. */
export type PushChannelGroup = {
	id: string | null;
	label: string;
	/** The channels to show: all of them, or the ones a search found. */
	rows: PushChannelRow[];
	/** Every channel of the folder is shown, so a switch for the folder means what is on screen. */
	whole: boolean;
};

/** Upper and lower case, "#", "-", "_" and spaces make no difference: "Sabi forum" finds #sabi-forum. */
function plain(text: string): string {
	return text.toLocaleLowerCase().replace(/[\s#_-]+/g, ' ').trim();
}

/** The nearest folder above a channel. Broken or circular parents count as no folder. */
function folderOf(channel: Channel, byId: ReadonlyMap<string, Channel>): Channel | null {
	const seen = new Set([channel.id]);
	let above = channel.parentId ?? channel.parentChannelId;
	while (above && !seen.has(above)) {
		seen.add(above);
		const parent = byId.get(above);
		if (!parent) return null;
		if (parent.type === 'category') return parent;
		above = parent.parentId ?? parent.parentChannelId;
	}
	return null;
}

/**
 * The rows by folder, folders in alphabetical order and the channels in no folder last. A search
 * keeps the channels whose name holds what was typed; one that names a folder keeps all of its
 * channels. Folders without a match are left out.
 */
export function groupPushChannels(list: Channel[], query = ''): PushChannelGroup[] {
	const byId = new Map(list.map((channel) => [channel.id, channel]));
	const groups = new Map<string | null, PushChannelGroup>();
	for (const row of buildPushChannelRows(list)) {
		const folder = folderOf(byId.get(row.id)!, byId);
		const id = folder?.id ?? null;
		if (!groups.has(id)) groups.set(id, { id, label: folder ? String(folder.name || '').trim() || folder.id : '', rows: [], whole: true });
		groups.get(id)!.rows.push(row);
	}
	const wanted = plain(query);
	return [...groups.values()]
		.map((group) => {
			if (!wanted || (group.id && plain(group.label).includes(wanted))) return group;
			const rows = group.rows.filter((row) => plain(row.label).includes(wanted));
			return { ...group, rows, whole: rows.length === group.rows.length };
		})
		.filter((group) => group.rows.length > 0)
		.sort((a, b) => Number(a.id === null) - Number(b.id === null) || a.label.localeCompare(b.label) || String(a.id).localeCompare(String(b.id)));
}

/** The channels a folder's own switch turns on or off. */
export function pushChannelsInFolder(list: Channel[], folderId: string): string[] {
	return groupPushChannels(list).find((group) => group.id === folderId)?.rows.map((row) => row.id) ?? [];
}

/** Kinds of room whose new posts send notifications, so the new-room form offers them. */
export const roomCanNotify = (type: string): boolean => type === 'text' || type === 'announcement' || type === 'forum';

/** Switches one more room on for this account. False when it could not be saved; the rest of the list is never lost. */
export async function notifyAboutRoom(channelId: string): Promise<boolean> {
	const { changePushChannelPrefs } = await import('./pushClient');
	return (await changePushChannelPrefs([channelId], [])) !== null;
}
