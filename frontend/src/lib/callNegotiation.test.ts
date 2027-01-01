import { describe as group, expect, test } from 'bun:test';
import {
	acceptAnswer, acceptOffer, changesConnection, expectCamera, hear, makeAnswer, makeOffer, offerNeeded, PeerQueue, saidAll, setPeerCamera, watchClosing, whileOpen, word,
	type CallDescription, type NegotiatedPeer
} from './callNegotiation';

/** Enough of a peer connection for the order of things. Real ones: scripts/dm-call-camera-browser-smoke.mjs. */
function peer(name: string, answersOffer: boolean): NegotiatedPeer & { steps: string[] } {
	const steps: string[] = [], lanes: any[] = [];
	const sdp = () => `v=0\r\na=fingerprint:sha-256 ${name}\r\n`;
	const pc = {
		signalingState: 'stable', steps,
		createOffer: async (options: RTCOfferOptions) => ({ type: 'offer', sdp: sdp() + (options.iceRestart ? 'restart' : '') }),
		createAnswer: async () => ({ type: 'answer', sdp: sdp() }),
		setLocalDescription: async ({ type }: RTCSessionDescriptionInit) => {
			steps.push(`local ${type}`);
			pc.signalingState = type === 'offer' ? 'have-local-offer' : 'stable';
			if (type === 'answer') for (const lane of lanes) lane.currentDirection = lane.direction;
		},
		setRemoteDescription: async ({ type }: RTCSessionDescriptionInit) => {
			if (type === 'answer' ? pc.signalingState !== 'have-local-offer' : pc.signalingState !== 'stable') throw new Error(`${type} in ${pc.signalingState}`);
			steps.push(`remote ${type}`);
			pc.signalingState = type === 'answer' ? 'stable' : 'have-remote-offer';
			if (type === 'answer') for (const lane of lanes) lane.currentDirection = lane.direction;
			if (type === 'offer' && !lanes.length) lanes.push(lane('video', 'recvonly'));
		},
		getTransceivers: () => lanes,
		addTransceiver: (kind: string, { direction }: { direction: string }) => {
			const made = lane(kind, direction);
			lanes.push(made);
		},
		addTrack: (track: MediaStreamTrack) => { const made = lane(track.kind, 'sendrecv'); made.sender.track = track; lanes.push(made); }
	};
	const lane = (kind: string, direction: string): any => ({
		direction, currentDirection: null, receiver: { track: { kind } },
		sender: { track: null, setStreams() {}, async replaceTrack(track: unknown) { this.track = track; } }
	});
	return { pc: pc as unknown as RTCPeerConnection, answersOffer, keepsConnection: true, steps };
}

const camera = { kind: 'video' } as MediaStreamTrack;
const stream = {} as MediaStream;
async function connected() {
	const caller = peer('caller', false), callee = peer('callee', true);
	caller.remoteCertificate = 'sha-256 callee';
	callee.remoteCertificate = 'sha-256 caller';
	return { caller, callee };
}

/** The side that answered takes in an offer and answers it, as the call engine does. */
async function answer(callee: NegotiatedPeer, offer: CallDescription): Promise<CallDescription> {
	await acceptOffer(callee, offer);
	if (callee.camera) await setPeerCamera(callee, callee.camera, stream);
	return makeAnswer(callee);
}

test('both cameras at the same moment: one offer, one answer, both agreed, nothing taken back', async () => {
	const { caller, callee } = await connected();
	await setPeerCamera(caller, camera, stream);
	await setPeerCamera(callee, camera, stream);
	const offer = await makeOffer(caller);
	expect(offerNeeded(callee)).toBe(true);
	const asks = word(callee, true); // crosses the offer
	hear(caller, asks);
	expect(caller.remoteCamera).toBe(true);
	expect(await makeOffer(caller)).toBeNull();
	expect(caller.offerWaiting).toBe(true);
	expect(await acceptAnswer(caller, await answer(callee, offer!))).toBe(true);
	expect(callee.steps).toEqual(['remote offer', 'local answer']);
	expect(caller.steps).toEqual(['local offer', 'remote answer']);
	expect([offerNeeded(caller), offerNeeded(callee), callee.saidCamera]).toEqual([false, false, true]);
});

test('the side that answered waits for the lane an offer brings', async () => {
	const { callee } = await connected();
	await setPeerCamera(callee, camera, stream);
	expect(callee.pc.getTransceivers()).toHaveLength(0);
	expect(offerNeeded(callee)).toBe(true);
	await answer(callee, { type: 'offer', sdp: 'a=fingerprint:sha-256 caller', keepsConnection: true });
	expect(callee.pc.getTransceivers().map(lane => lane.sender.track)).toEqual([camera]);
	expect(offerNeeded(callee)).toBe(false);
});

test('a word is no offer: it has no description, and no older app gets one by mistake', () => {
	const callee = peer('callee', true);
	expect(word(callee, false)).toEqual({ type: 'offer', sdp: '', keepsConnection: true, camera: false, word: { wantsOffer: false, newPath: false } });
	expect(changesConnection(callee, word(callee, true))).toBe(false);
});

test('says which pictures a weak line holds back, once, and nothing about a camera that is off', async () => {
	const { caller, callee } = await connected();
	await setPeerCamera(caller, camera, stream);
	hear(callee, word(caller, false));
	expect([saidAll(caller), callee.remoteHeldBack]).toEqual([true, []]);
	caller.heldBack = ['camera', 'screen'];
	expect(saidAll(caller)).toBe(false);
	hear(callee, word(caller, false));
	expect([saidAll(caller), callee.remoteCamera, callee.remoteHeldBack]).toEqual([true, true, ['camera', 'screen']]);
	await setPeerCamera(caller, null, stream);
	hear(callee, word(caller, false));
	expect([callee.remoteCamera, callee.remoteHeldBack]).toEqual([false, ['screen']]);
	// Nonsense from the other side is no picture.
	hear(callee, { type: 'offer', sdp: '', camera: true, heldBack: 'camera' as never });
	expect(callee.remoteHeldBack).toEqual([]);
});

test('in a group it says whether the other one is heard through the server, once; an older app says nothing of that', () => {
	const ann = peer('ann', false), ben = peer('ben', true);
	ann.hearsYou = false;
	hear(ben, word(ann, false));
	expect([saidAll(ann), ben.remoteHearsYou]).toEqual([true, false]);
	ann.hearsYou = true;
	expect(saidAll(ann)).toBe(false);
	hear(ben, word(ann, false));
	expect([saidAll(ann), ben.remoteHearsYou]).toEqual([true, true]);
	hear(ann, word(ben, false)); // it knows nothing of this, or it is a call of two
	expect(ann.remoteHearsYou).toBeUndefined();
	hear(ben, { type: 'offer', sdp: '', hearsYou: 'yes' as never });
	expect(ben.remoteHearsYou).toBeUndefined();
});

group('one offer at a time', () => {
	test('a second change waits for the answer to the first', async () => {
		const { caller } = await connected();
		expect(await makeOffer(caller)).not.toBeNull();
		expect(await makeOffer(caller)).toBeNull();
		expect(caller.offerWaiting).toBe(true);
	});
	test('an offer whose answer was lost can be repeated, and a second answer is passed over', async () => {
		const { caller } = await connected();
		await makeOffer(caller);
		expect((await makeOffer(caller, { again: true, iceRestart: true }))?.sdp).toContain('restart');
		const reply: CallDescription = { type: 'answer', sdp: 'a=fingerprint:sha-256 callee', keepsConnection: true };
		expect(await acceptAnswer(caller, reply)).toBe(true);
		expect(await acceptAnswer(caller, reply)).toBe(false);
	});
});

test('an offer from another connection does not change this one', async () => {
	const { callee } = await connected();
	const offer = (certificate: string): CallDescription => ({ type: 'offer', sdp: `v=0\r\n${certificate}` });
	expect(changesConnection(callee, offer('a=fingerprint:SHA-256 Caller\r\n'))).toBe(true);
	expect(changesConnection(callee, offer('a=fingerprint:sha-256 other\r\n'))).toBe(false);
	expect(changesConnection(callee, offer(''))).toBe(false);
});

group('the camera', () => {
	test('needs one agreement; after that it goes on and off on the same open lane', async () => {
		const { caller } = await connected();
		await setPeerCamera(caller, camera, stream);
		expect(offerNeeded(caller)).toBe(true);
		await makeOffer(caller);
		await acceptAnswer(caller, { type: 'answer', sdp: 'a=fingerprint:sha-256 callee', keepsConnection: true });
		for (const track of [null, camera, null, camera]) {
			await setPeerCamera(caller, track, stream);
			expect(caller.pc.getTransceivers().map(lane => [lane.direction, lane.sender.track])).toEqual([['sendrecv', track]]);
			expect(offerNeeded(caller)).toBe(false);
			expect(word(caller, false).camera).toBe(track !== null);
		}
	});
	test('makes room for the picture of an older app without sending one', async () => {
		const { caller } = await connected();
		expectCamera(caller.pc); expectCamera(caller.pc);
		expect(caller.pc.getTransceivers().map(lane => lane.direction)).toEqual(['recvonly']);
	});
});

test('the queue keeps the order for each peer and goes on after a failure', async () => {
	const queue = new PeerQueue(), seen: string[] = [];
	const slow = queue.run('a', async () => { await new Promise(resolve => setTimeout(resolve, 10)); seen.push('a1'); throw new Error('no'); });
	const next = queue.run('a', () => { seen.push('a2'); });
	await queue.run('b', () => { seen.push('b'); });
	await expect(slow).rejects.toThrow('no');
	await next;
	expect(seen).toEqual(['b', 'a1', 'a2']);
});

test('a step on a connection that is closed meanwhile ends, and the next call gets its turn', async () => {
	const queue = new PeerQueue(), hung = peer('hung', false);
	watchClosing(hung);
	const step = queue.run('a', () => whileOpen(hung, () => new Promise<void>(() => {}))); // what a browser does then
	const next = queue.run('a', () => 'next call');
	hung.close!();
	await expect(step).rejects.toThrow('closed');
	expect(await next).toBe('next call');
});
