/**
 * How an invitation becomes something to send. On a server with an address of its own that is a link.
 * The place the desktop app runs itself has up to two: a link for its Wi-Fi, and a whole message that
 * works from other houses. The key in that message is known to this app alone, so it is kept here, or
 * nobody could copy the message again.
 */
import { makeFarInvitation, makeInvitation, type FarDoor } from './hostInvites';
import { asked, makeOne, type Invitation, type Made, type Wish } from './invitations';
import { PlainProblem } from './hosting/plainProblem';
import type { HostCommand, HostStatus } from './hosting/status';

export interface ToSend { link: string; message: string }
/** What the message says about who and how long. */
export interface Terms { until: number | null; places: number | null }

export interface Way {
	/** Who may be told: false where no link made here would lead anywhere. */
	works: boolean;
	make: (wish: Wish) => Promise<Made>;
	/** Null: this app has no way to write it down again. */
	write: (made: Made, terms: Terms) => ToSend | null;
	/** The links there are, so that nothing is kept about the others. */
	keep?: (list: Invitation[]) => void;
}

export function serverWay(server: string): Way {
	let works = true;
	try { makeInvitation(server, '0'.repeat(64)); } catch { works = false; }
	return { works, make: (wish) => makeOne(server, wish), write: ({ token }) => ({ link: makeInvitation(server, token), message: '' }) };
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;
/** One invitation to the place on this computer: the way in from other houses, or an address the owner typed. */
export interface Kept { door?: FarDoor; address?: string; /** Made by "Invite a friend", and nobody has copied it yet. */ fresh?: boolean }
const KEPT = 'wabi.host.invitations.v1';

function readKept(store: Store, serverId: string | null): Record<string, Kept> {
	try {
		const kept = JSON.parse(store.getItem(KEPT) ?? 'null') as { serverId?: unknown; ways?: unknown } | null;
		return serverId && kept?.serverId === serverId && kept.ways && typeof kept.ways === 'object' ? kept.ways as Record<string, Kept> : {};
	} catch { return {}; }
}
function writeKept(store: Store, serverId: string | null, ways: Record<string, Kept>): void {
	try { if (serverId) store.setItem(KEPT, JSON.stringify({ serverId, ways })); } catch { /* then that one can't be copied again */ }
}
export function rememberWay(store: Store, host: HostStatus, id: string, way: Kept): void {
	writeKept(store, host.serverId, { ...readKept(store, host.serverId), [id]: way });
}
export const wayOf = (store: Store, host: HostStatus, id: string): Kept | undefined => readKept(store, host.serverId)[id];

/** One that was made and never given to anybody: looking at the page once more need not make another. */
export function freshOne(store: Store, host: HostStatus, list: Invitation[]): Invitation | undefined {
	const tomorrow = Date.now() + 24 * 3600_000;
	return list.find((one) => {
		const way = wayOf(store, host, one.id);
		return way?.fresh && way.door && one.state === 'waiting' && one.copy === 'ready' && !one.used && !one.opened && !one.roleId && (one.until ?? Infinity) > tomorrow;
	});
}

/** `address`: where friends in the Wi-Fi find it, empty while the Wi-Fi is shut. `letter` writes the message around the code. */
export function ownPlaceWay({ command, host, token, store, address, letter }: {
	command: HostCommand; host: HostStatus; token: () => string | null; store: Store; address: string;
	letter: (code: string, terms: Terms) => string;
}): Way {
	return {
		works: host.sharing !== 'local',
		async make(wish) {
			const made = await command<Made>('host_invite', { token: token(), invitation: asked(wish), anywhere: true });
			if (made.door) rememberWay(store, host, made.id, { door: made.door });
			return made;
		},
		write({ id, token: secret, door }, terms) {
			const way = wayOf(store, host, id);
			const far = door ?? way?.door;
			const server = way?.address ?? address;
			if (!far && !server) return null;
			return { link: server ? makeInvitation(server, secret) : '', message: far ? letter(makeFarInvitation(secret, far), terms) : '' };
		},
		keep(list) {
			const ways = readKept(store, host.serverId);
			const left = Object.fromEntries(Object.entries(ways).filter(([id]) => list.some((one) => one.id === id && one.state !== 'taken_back')));
			if (Object.keys(left).length < Object.keys(ways).length) writeKept(store, host.serverId, left);
		}
	};
}

/** The app says "token" and "host" in its answers; the page has words for the ones that can happen here. */
export function ownPlaceProblem(cause: unknown): unknown {
	return String(cause).includes('No way out of this house right now') ? new PlainProblem('host_page.problem_no_way_out') : cause;
}
