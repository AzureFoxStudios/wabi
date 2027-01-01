import type { ConnectionState } from '$lib/socketConnectionState';

export type BadgeStatus = 'online' | 'offline' | 'connecting' | 'reconnecting' | 'unreachable' | 'idle';

/**
 * What the connection badge says.
 *
 * A connected socket is proof the server is reachable, so it outranks the
 * browser's own offline flag: `navigator.onLine` is wrong on some desktops
 * (VPN-only links, WebKitGTK without a network monitor), and "Work offline"
 * is a choice made before a connection existed. Without this the badge read
 * "Offline" while messages were going out.
 */
export function badgeStatus(socketState: ConnectionState, browserOnline: boolean, workOffline: boolean): BadgeStatus {
	if (socketState === 'connected') return 'online';
	if (!browserOnline || workOffline) return 'offline';
	switch (socketState) {
		case 'connecting':
			return 'connecting';
		case 'reconnecting':
			return 'reconnecting';
		case 'failed':
			return 'unreachable';
		default:
			// Idle or pre-auth (login screen): no socket by design.
			return 'idle';
	}
}

/**
 * A server in somebody's home network: plain http and a private IPv4 address. There a lost connection
 * is mostly the computer that is off or a phone that left the Wi-Fi. This computer's own address is not one.
 */
export function isHomeAddress(server: string): boolean {
	return /^http:\/\/(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+(:\d+)?\/?$/.test(server);
}

/** How long a lost connection may take to come back before the badge gets loud. */
export const HICCUP_MS = 4000;

/**
 * Whether the badge is loud: the red line across the top and the red label.
 *
 * No network and "server unreachable" are loud at once. A lost connection that is
 * being picked up again is only loud when it takes longer than a hiccup, and stays
 * loud until it is back, so the retries do not make it flicker. A first connection
 * was never online, so it is not a loss.
 */
export function badgeIsLoud(status: BadgeStatus, wasLoud: boolean, wasOnline: boolean, lostForMs: number): boolean {
	if (status === 'online' || status === 'idle') return false;
	if (status === 'offline' || status === 'unreachable') return true;
	return wasLoud || (wasOnline && lostForMs >= HICCUP_MS);
}
