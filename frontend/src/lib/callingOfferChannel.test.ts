import { expect, test } from 'bun:test';
import { queueIceCandidate } from './callingIce';
import type { PeerConnectionState } from './callingTypes';

// A direct call has no channel. The server writes that as null in an offer; the app says undefined.
// The real call through a relay is in scripts/dm-call-end-to-end.mjs (WABI_CALL_TEST_THROUGH_RELAY=1).
test('the answering side keeps the caller\'s network addresses in a direct call', () => {
	// An offer can come after the call has ended, or in another tab of the same person: no connection then.
	// Which side gives way, and which keeps its connection: callNegotiation.test.ts, and with real
	// connections scripts/dm-call-camera-browser-smoke.mjs.

	const kept: unknown[] = [];
	const state = { channelId: undefined, hasRemoteDescription: true, pc: { addIceCandidate: async (candidate: unknown) => { kept.push(candidate); } } } as unknown as PeerConnectionState;
	// The comparison handleCallIceCandidate makes for a direct call.
	queueIceCandidate(new Map([['a:call', state]]), 'a:call', { candidate: 'relay' }, (peer) => peer.channelId === undefined);
	expect(kept).toHaveLength(1);
});
