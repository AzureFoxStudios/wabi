import { afterEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

const tick = (ms = 1) => new Promise((done) => setTimeout(done, ms));
let identity: () => Promise<object | null>;
let fingerprint: () => Promise<string>;
let certificate: () => Promise<object>;
let made: FakeConnection[] = [];

mock.module('$lib/e2ee', () => ({
	directLinkLocalDevice: () => identity(),
	signDirectLinkPayload: async () => 'c2ln',
	verifyDirectLinkPayload: async () => { await tick(); return 'ok'; },
	pinnedDeviceFingerprint: async () => { await tick(); return fingerprint(); }
}));
mock.module('$lib/turnConfig', () => ({ getStunServers: () => [] }));

const SDP = `v=0\r\na=fingerprint:sha-256 ${Array(32).fill('AB').join(':')}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`;

/** As a browser's own: a second reply is refused, because the connection is 'stable' by then. */
class FakeConnection extends EventTarget {
	static generateCertificate = () => certificate();
	iceGatheringState = 'complete';
	connectionState = 'new';
	signalingState = 'stable';
	localDescription: unknown = null;
	replies = 0;
	closed = false;
	constructor(options: { certificates: unknown[] }) {
		super();
		if ((options.certificates[0] as { bad?: boolean }).bad) throw new DOMException('bad address', 'SyntaxError');
		made.push(this);
	}
	createDataChannel(label: string) { return Object.assign(new EventTarget(), { label, readyState: 'connecting', close() {} }); }
	async createOffer() { return { type: 'offer', sdp: SDP }; }
	async setLocalDescription(description: unknown) { this.localDescription = description; this.signalingState = 'have-local-offer'; }
	async setRemoteDescription() {
		this.replies += 1;
		if (this.signalingState !== 'have-local-offer') throw new DOMException('Called in wrong state: stable', 'InvalidStateError');
		this.signalingState = 'stable';
	}
	close() { this.closed = true; }
}
(globalThis as any).RTCPeerConnection = FakeConnection;

const { acceptDirectOffer, completeDirectOffer, directDm, endDirectDm, startDirectOffer } = await import('./directDmSession');
const { createDirectCode, directPayloadHash, readDirectCode } = await import('./directDmCodes');

const DM = 'dm-user-2-user-3';
const target = { channelId: DM, peerUserId: 2 };
const state = () => { const { phase, problem } = get(directDm); return { phase, problem }; };
const reset = () => {
	identity = async () => ({ userId: 3, deviceId: 'd_me', fingerprint: 'mine' });
	fingerprint = async () => 'aaaa bbbb';
	certificate = async () => ({});
	made = [];
};
reset();
afterEach(() => { endDirectDm(); reset(); });

/** What the other person's app answers to the code on screen. */
async function reply(): Promise<string> {
	const mine = await readDirectCode(get(directDm).myCode!, { kind: 'offer', dm: DM, me: 2, peer: 3 }, async () => 'ok');
	return (await createDirectCode({
		kind: 'answer', dm: DM, from: { u: 2, d: 'd_peer' }, to: 3, sdp: SDP, pq: false, offerHash: await directPayloadHash(mine.payloadJson)
	}, async () => 'c2ln')).code;
}

describe('making a code', () => {
	const ways = { 'the first person': () => startDirectOffer(target), 'the person who replies': () => acceptDirectOffer(target, 'WABI-DIRECT-1:x') };
	for (const [who, start] of Object.entries(ways)) {
		test(`${who}: when this device cannot do it, the dialog says so and does not wait for ever`, async () => {
			certificate = async () => { throw new DOMException('no', 'NotSupportedError'); };
			await start();
			expect(state()).toEqual({ phase: 'failed', problem: 'no-webrtc' });

			certificate = async () => ({ bad: true });
			await start();
			expect(state()).toEqual({ phase: 'failed', problem: 'connect-failed' });
		});
	}

	test('closing the dialog while the code is made does not bring an error back', async () => {
		let refuse!: (reason: Error) => void;
		certificate = () => new Promise((_done, no) => { refuse = no; });
		const late = startDirectOffer(target);
		await tick(20);
		endDirectDm();
		refuse(new Error('late'));
		await late;
		expect(state().phase).toBe('idle');

		let nobody!: (device: null) => void;
		identity = () => new Promise((done) => { nobody = done; });
		const later = startDirectOffer(target);
		endDirectDm();
		nobody(null);
		await later;
		expect(state().phase).toBe('idle');
	});

	test('closed and started again at once: only the second attempt goes on', async () => {
		const waiting: Array<(certificate: object) => void> = [];
		certificate = () => new Promise((done) => { waiting.push(done); });
		const first = startDirectOffer(target);
		await tick(20);
		endDirectDm();
		const second = startDirectOffer(target);
		await tick(20);
		for (const done of waiting) done({});
		await Promise.all([first, second]);
		expect(state().phase).toBe('offer-ready');
		expect(made.length).toBe(1);
	});
});

describe('pasting the reply', () => {
	test('Connect pressed twice uses the reply once', async () => {
		await startDirectOffer(target);
		const code = await reply();
		await Promise.all([completeDirectOffer(code), completeDirectOffer(code)]);
		expect(made[0].replies).toBe(1);
		expect(state()).toEqual({ phase: 'connecting', problem: null });
	});

	test('a wrong code leaves room for the right one', async () => {
		await startDirectOffer(target);
		await completeDirectOffer('nonsense');
		expect(state()).toEqual({ phase: 'offer-ready', problem: 'malformed' });
		await completeDirectOffer(await reply());
		expect(state()).toEqual({ phase: 'connecting', problem: null });
	});

	test('a check that breaks off ends in words, not in silence', async () => {
		await startDirectOffer(target);
		fingerprint = async () => { throw new Error('no digest'); };
		await completeDirectOffer(await reply());
		expect(state()).toEqual({ phase: 'failed', problem: 'connect-failed' });
	});
});
