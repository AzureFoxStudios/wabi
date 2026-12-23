import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { queueIceCandidate } from './callingIce';
import type { PeerConnectionState } from './callingTypes';

// A direct call has no channel. The server writes that as null in an offer; the app says undefined.
// The real call through a relay is in scripts/dm-call-end-to-end.mjs (WABI_CALL_TEST_THROUGH_RELAY=1).
test('the answering side keeps the caller\'s network addresses in a direct call', () => {
	const source = readFileSync(join(import.meta.dir, 'calling_impl_core.ts'), 'utf8');
	const answer = source.slice(source.indexOf('export async function handleCallOffer('), source.indexOf('export async function handleCallAnswer('));
	const made = answer.indexOf('channelId ||= undefined;');
	expect(made).toBeGreaterThan(0);
	expect(made).toBeLessThan(answer.indexOf('captureGroupAccess('));
	expect(made).toBeLessThan(answer.indexOf('createPeerConnection('));
	// Only the side that answered gives its connection up for another offer. What the two apps do
	// when both switch a camera on is tried by the same script.
	expect(answer).toContain('if (!channelId && existing && !existing.answersOffer &&');
	expect(answer).toContain('offerState.answersOffer = true;');

	const kept: unknown[] = [];
	const state = { channelId: undefined, hasRemoteDescription: true, pc: { addIceCandidate: async (candidate: unknown) => { kept.push(candidate); } } } as unknown as PeerConnectionState;
	// The comparison handleCallIceCandidate makes for a direct call.
	queueIceCandidate(new Map([['a:call', state]]), 'a:call', { candidate: 'relay' }, (peer) => peer.channelId === undefined);
	expect(kept).toHaveLength(1);
});
