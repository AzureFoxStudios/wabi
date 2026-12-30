/** Which way a call goes. Everything that tells somebody takes the answer and its words from here. */
import { derived, writable } from 'svelte/store';
import { callSessions, focusedCallSessionId } from './callSessionManager';
import type { CallSessionTransport } from './callSessionTypes';
import { callConnectionDiagnostics } from './callingStateStores';
import type { CallConnectionDiagnostics } from './callingTypes';

export type CallRoute = 'server' | 'straight' | 'helper' | 'media-server';

export const CALL_ROUTE_LABELS: Record<CallRoute, string> = {
	server: 'calls.route_server',
	straight: 'calls.route_direct',
	helper: 'calls.route_helper',
	'media-server': 'conn_diag.media_server_route'
};

/**
 * Null until it is known. `transport` is the one of the call's own session, which has none before it is
 * connected. `callTransportState` cannot answer this: it says 'p2p' before anything is connected, and it
 * is one for all calls, so a room joined beside a direct call changes it.
 */
export function callRoute(transport: CallSessionTransport | undefined, { throughHelper }: Pick<CallConnectionDiagnostics, 'throughHelper'>): CallRoute | null {
	if (transport === 'wabidb') return 'server';
	if (transport === 'sfu') return 'media-server';
	if (transport !== 'p2p' || throughHelper == null) return null;
	return throughHelper ? 'helper' : 'straight';
}

/** The way of the call that has the focus. */
export const currentCallRoute = derived([callSessions, focusedCallSessionId, callConnectionDiagnostics], ([sessions, id, diagnostics]) =>
	callRoute(id ? sessions.get(id)?.transport : null, diagnostics));

/** Stays after the call, for Settings. */
export const lastCallRoute = writable<CallRoute | null>(null);
currentCallRoute.subscribe((route) => { if (route) lastCallRoute.set(route); });
