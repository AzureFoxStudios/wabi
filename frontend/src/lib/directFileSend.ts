/**
 * "Send straight to kai": the row in the clip menu of a private chat with one person. The part that
 * connects two devices (p2pFileTransfer.ts) is not loaded before somebody presses it.
 */
import { derived, get } from 'svelte/store';
import { openChannel } from './channelNavigation';
import type { MenuEntry } from './components/context-menu/ContextMenu.svelte';
import { isDetachedWindow } from './detachedSession';
import { cachedE2eeStatus } from './dm/dmE2eeState';
import { livePresenceForUser } from './dmPresentation';
import { sameNetworkOnly, transfersTab } from './fileTransfers';
import { isGuestAccount } from './guestAccount';
import { _ } from './i18n';
import { openRightPanel } from './layoutStoreRightPanel';
import { getUserIdentityKey } from './localNicknames';
import { hasPeerConnection } from './mediaCapabilities';
import { users } from './presenceIdentity';
import type { PrivacyState } from './privacy/privacyState';
import { sharedIntoRoom } from './share/sharedIntoRoom';
import type { User } from './socket-types';
import { connected } from './socketConnectionState';
import { expressionScope } from './stickers/preferences';
import { toast } from './toast';

type Transport = Pick<typeof import('./p2pFileTransfer'), 'sendFileP2P'>;

/** The message field somebody picked files at. `input` goes with it when another chat takes its place. */
export interface PickedAt {
	input: HTMLInputElement;
	room: string;
	privacy: () => PrivacyState;
	upload: (files: File[]) => void;
}

/**
 * Here the server can read along anyway. Anywhere else, and while it is not known yet, it is not told
 * what a file is called. A chat somebody else has made server-readable is not that yet for a person
 * who has not chosen it themselves: `privacy` calls both "server-readable".
 */
const READABLE: readonly PrivacyState[] = ['server-readable', 'server-readable-by-choice'];
function serverReads({ input, room, privacy }: PickedAt): boolean {
	// What a message field that is gone says is about the chat in its place.
	if (!input.isConnected || !READABLE.includes(privacy())) return false;
	const status = cachedE2eeStatus(room);
	return Boolean(status && (!status.serverReadableSelected || status.serverReadableAllowedByMe));
}

/** Why nothing can go straight to them right now. */
function obstacle(person: User, live: User[], line: boolean): string | null {
	if (person.isBot || isGuestAccount(person)) return 'transfer.not_for_them';
	if (!hasPeerConnection()) return 'direct_dm.problem.no_webrtc';
	if (!line) return 'wb.away';
	return livePresenceForUser(person, live, line) === 'offline' ? 'user.status.offline' : null;
}

/**
 * The row, or none where there is no other person, and none in a window of its own: what is on its
 * way has no list there. What it shows them is said here, before anything is picked.
 */
export const directFileRow = derived([_, users, connected, sameNetworkOnly, expressionScope], ([$_, $users, $connected, $sameNetworkOnly, $scope]) => (person: User | null, pick: (person: User) => void): MenuEntry[] => {
	if (!person || isDetachedWindow()) return [];
	const values = { name: person.username };
	const why = obstacle(person, $users, $connected);
	const near = $scope && $sameNetworkOnly === $scope ? `${$_('transfer.same_network')} ` : '';
	return [{
		id: 'straight', label: $_('transfer.send_to', { values }), keepCase: true, icon: 'send',
		hint: why ? $_(why, { values }) : near + $_('transfer.ip_note'), disabled: Boolean(why), onSelect: () => pick(person)
	}];
});

/** Asks for files and offers them to that person, whatever is on the screen by then. */
export function pickDirectFiles(person: User, at: PickedAt): void {
	// It loads while they look for their file. If it fails, that is said once there is something to send.
	const transport = import('./p2pFileTransfer');
	transport.catch(() => {});
	const { input } = at;
	const scope = get(expressionScope);
	// The same file can be picked twice in a row.
	input.value = '';
	input.onchange = () => {
		const files = [...(input.files ?? [])];
		if (files.length) void sendStraight(transport, person, files, at, scope);
	};
	input.click();
}

/** When nothing can go straight from here, they can be uploaded instead. `scope`: who picked them, and on which server. For anybody else nothing happens. */
export async function sendStraight(transport: Promise<Transport>, person: User, files: File[], at: PickedAt, scope = get(expressionScope)): Promise<void> {
	const theirs = () => scope === get(expressionScope);
	try {
		const { sendFileP2P } = await transport;
		if (!theirs()) return;
		const nameless = !serverReads(at);
		for (const file of files) void sendFileP2P({ id: getUserIdentityKey(person), name: person.username }, file, { nameless });
		transfersTab.set('outgoing');
		openRightPanel('transfers');
	} catch (error) {
		console.warn('[P2P] Not loaded:', error);
		if (!theirs()) return;
		// No "Retry": what failed to load once stays that way in some browsers until the page is loaded again.
		toast(get(_)('transfer.why_refused', { values: { name: person.username } }), { tone: 'warning', timeout: 30_000, action: get(_)('chat.compose.upload_file'), onAction: () => upload(files, at) });
	}
}

/** Into the message field they were picked at. If that is gone, its chat opens again and takes them from here. */
function upload(files: File[], at: PickedAt): void {
	if (at.input.isConnected) return at.upload(files);
	sharedIntoRoom.set({ id: 'straight', channelId: at.room, text: '', files, taken: () => {}, back: () => {} });
	openChannel(at.room);
}
