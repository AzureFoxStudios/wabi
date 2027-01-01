import { expect, test } from 'bun:test';
import type { PeerConnectionState } from './callingTypes';
import { lookAtLine, wayOf, type CandidatePair } from './directLineWatch';

type Picture = 'camera' | 'screen';
type Kind = 'chromium' | 'safari' | 'firefox';

/** What a browser keeps for one thing it sends. */
const sender = (kind: 'audio' | 'video', encoding: object = {}) => {
	let settings = { encodings: [{ active: true, ...encoding }] };
	return { track: { kind, enabled: true }, getParameters: () => structuredClone(settings), setParameters: async (next: typeof settings) => { settings = next; } };
};
const connection = (...sent: ReturnType<typeof sender>[]) => ({ getSenders: () => sent,
	getTransceivers: () => sent.map((one) => ({ sender: one, receiver: { track: { kind: one.track.kind } } })) }) as unknown as RTCPeerConnection;
const goes = (one: ReturnType<typeof sender>) => one.getParameters().encodings[0].active;

/** The covers of the packets of a voice, in kilobits a second. */
const COVERS = 24;

/**
 * One end of a direct call in numbers: its line, and what its browser sends and says. The app's own rules run on top of it.
 * What does not fit through waits, five seconds at most, and everything behind it waits as long.
 */
class End {
	/** Nobody speaks here: the voice is hardly more than the covers of its packets. */
	quiet = false;
	/** The other one says so when the words from here come late. */
	says = false;
	/** So much of the words from there had to be made up here, and whether anything of them comes at all. */
	madeUp = 0;
	silentThere = false;
	/** An answer takes so much longer for a reason that has nothing to do with this end. */
	answersWait = 0;
	/** This browser never gives the voice more, whatever it may take. In kilobits a second. */
	givesVoice = Infinity;

	private at = 0;
	private waiting = 0;
	/** What the browser thinks that fits through. The shared screen has a connection of its own, and the browser learns for each by itself. */
	private readonly thinks = { call: 300, screen: 300 };
	private readonly voice: ReturnType<typeof sender>;
	private readonly pictures = { camera: sender('video'), screen: sender('video') };
	private readonly screen = connection(this.pictures.screen);
	private readonly state: PeerConnectionState;
	private readonly counted = { bytesSent: 0, packetsReceived: 0, totalSamplesReceived: 0, concealedSamples: 0 };

	/** `fits`: kilobits a second from here to there. `answer`: ms until an answer when nothing waits.
	 *  Chromium makes the voice smaller by itself, Safari and Firefox do not, and Firefox does not say what fits through. */
	constructor(public fits: number, public answer = 40, private readonly kind: Kind = 'chromium', most = 64_000) {
		this.voice = sender('audio', { maxBitrate: most, ...(kind === 'chromium' ? { adaptivePtime: true } : {}) });
		this.state = { pc: connection(this.voice, this.pictures.camera) } as unknown as PeerConnectionState;
	}

	/** The app lets the voice take so many kilobits a second from now on. */
	async lets(most: number) {
		const settings = this.voice.getParameters();
		Object.assign(settings.encodings[0], { maxBitrate: most * 1000 });
		await this.voice.setParameters(settings);
	}

	/** What is held back, and the kilobits a second that the voice may take. */
	private now() { return { held: [...this.state.heldBack ?? []], most: (this.voice.getParameters().encodings[0] as { maxBitrate?: number }).maxBitrate! / 1000 }; }

	async run(seconds: number, ...wanted: Picture[]) {
		/** `late`: seconds in which the voice came more than a second late. `shown`: in which a picture went out. `tries`: how often one went
		 *  out again after it was held back. `asked`: how often the other one was asked for no pictures. */
		const seen = { ...this.now(), late: 0, shown: 0, tries: 0, asked: 0 }, steps: string[] = [];
		this.state.camera = wanted.includes('camera') ? {} as MediaStreamTrack : null;
		for (let gone = 0; gone < seconds; gone++) {
			const { thinks } = this, { most } = this.now(), going = wanted.filter((one) => goes(this.pictures[one]));
			const target = Math.min(this.givesVoice, this.kind === 'chromium' ? Math.min(most, Math.max(6, thinks.call - COVERS)) : most);
			const said = this.quiet ? 4 : target, voice = said + COVERS;
			const picture = (room: number) => Math.min(900, Math.max(35, room));
			// Never less than the least of each.
			const sent = { call: voice + (going.includes('camera') ? picture(thinks.call - voice) : 0), screen: going.includes('screen') ? picture(thinks.screen) : 0 }, all = sent.call + sent.screen;
			this.waiting = Math.max(0, Math.min(5 * this.fits, this.waiting + all - this.fits));
			for (const one of ['call', 'screen'] as const) {
				const known = 1.5 * sent[one] + 10; // without more to send a browser does not find out that more would fit
				if (this.waiting) thinks[one] = Math.min(thinks[one], 0.85 * this.fits * sent[one] / all);
				else if (thinks[one] < known) thinks[one] = Math.min(known, thinks[one] * 1.08 + 8);
			}
			this.at += 1000;
			const wait = 1000 * this.waiting / this.fits;
			if (wait > 1000) seen.late++;
			if (going.length) seen.shown++;

			const { counted } = this;
			counted.bytesSent += 1000 * said / 8;
			counted.packetsReceived += this.silentThere ? 0 : 50;
			counted.totalSamplesReceived += 48_000;
			counted.concealedSamples += this.silentThere ? 48_000 : 48_000 * this.madeUp;
			this.state.tooMuchThere = this.says && wait > 1000;
			const stats = new Map([{ type: 'outbound-rtp', kind: 'audio', bytesSent: counted.bytesSent, ...(this.kind === 'firefox' ? {} : { targetBitrate: target * 1000 }) },
				{ type: 'inbound-rtp', kind: 'audio', ...counted }, { type: 'remote-inbound-rtp', kind: 'audio', fractionLost: 0 }].map((one) => [one.type, one])) as unknown as RTCStatsReport;
			const pair = { id: 'a', currentRoundTripTime: (this.answer + wait + this.answersWait) / 1000, ...(this.kind === 'firefox' ? {} : { availableOutgoingBitrate: thinks.call * 1000 }) } as CandidatePair;
			await lookAtLine(this.state, wayOf(this.state.pc, stats, pair, this.at), {
				screenOf: () => wanted.includes('screen') ? this.screen : undefined, getsPictures: () => false, throughServer: () => null, inTurn: (_, work) => work(),
				say: (state) => { if (state.tooMuchHere) seen.asked++; state.tooMuchHere = false; }
			});
			if (wanted.some((one) => goes(this.pictures[one]) && !going.includes(one))) seen.tries++;
			Object.assign(seen, this.now());
			const step = `${seen.held.join()} ${seen.most}`.trim();
			if (step !== steps.at(-1)) steps.push(step);
		}
		return { ...seen, steps };
	}
}

for (const kind of ['chromium', 'safari', 'firefox'] as const) {
	test(`${kind}: on one bar of signal the picture goes and the voice comes on time, and it is back when the line is good`, async () => {
		const end = new End(3000, 40, kind);
		expect(await end.run(60, 'camera')).toMatchObject({ held: [], late: 0 });
		end.fits = 50; end.answer = 600;
		expect((await end.run(30, 'camera')).held).toEqual(['camera']);
		// For ten minutes no picture is tried where the browser says that the voice has less than it wants. Elsewhere the voice is
		// made whole now and then, ever more rarely, and then small again.
		const weak = await end.run(600, 'camera');
		expect(weak).toMatchObject({ tries: 0, shown: 0 });
		expect(weak.late).toBeLessThan(kind === 'chromium' ? 1 : 50);
		end.fits = 3000; end.answer = 40;
		expect(await end.run(330, 'camera')).toMatchObject({ held: [], most: 64 });
	});

	test(`${kind}: somebody who says nothing gets the camera back as well`, async () => {
		const end = new End(3000, 40, kind);
		await end.run(30, 'camera');
		end.quiet = true;
		end.fits = 40; end.answer = 600;
		expect((await end.run(20, 'camera')).held).toEqual(['camera']);
		end.fits = 3000; end.answer = 40;
		expect((await end.run(330, 'camera')).held).toEqual([]);
	});
}

for (const kind of ['safari', 'firefox'] as const) test(`${kind}: a line that is weak for twenty seconds just after the camera went on: a minute and a half later all of it is back`, async () => {
	const end = new End(3000, 40, kind);
	await end.run(10, 'camera');
	end.fits = 40; end.answer = 600;
	expect(await end.run(20, 'camera')).toMatchObject({ held: ['camera'], most: 16 });
	end.fits = 3000; end.answer = 40;
	expect(await end.run(90, 'camera')).toMatchObject({ held: [], most: 64 });
});

test('chromium: on one bar of signal the two take turns to speak, and no picture is tried in between', async () => {
	const end = new End(50, 600);
	expect((await end.run(60, 'camera')).held).toEqual(['camera']);
	for (let turn = 0; turn < 20; turn++) {
		end.quiet = turn % 2 === 0;
		expect(await end.run(30, 'camera')).toMatchObject({ tries: 0, late: 0 });
	}
});

for (const kind of ['safari', 'firefox'] as const) {
	test(`${kind}: a camera that goes on while the voice is small waits until the voice is whole`, async () => {
		const end = new End(3000, 40, kind);
		await end.run(30, 'camera');
		end.fits = 50; end.answer = 600;
		await end.run(40, 'camera');
		await end.run(3);
		expect(await end.run(30, 'camera')).toMatchObject({ held: ['camera'], most: 16 });
		end.fits = 3000; end.answer = 40;
		expect((await end.run(400, 'camera')).steps).toEqual(['camera 16', 'camera 32', 'camera 64', '64']);
	});
}

test('a short bad moment on a good line costs the picture a quarter of a minute', async () => {
	const end = new End(3000);
	await end.run(60, 'camera');
	end.fits = 40;
	expect((await end.run(12, 'camera')).held).toEqual(['camera']);
	end.fits = 3000;
	expect((await end.run(20, 'camera')).held).toEqual([]);
});

test('the camera gives way first, and the shared screen stays when that is enough', async () => {
	const end = new End(3000);
	await end.run(30, 'camera', 'screen');
	end.fits = 90; // for a small voice and one picture
	expect((await end.run(60, 'camera', 'screen')).held).toEqual(['camera']);
	end.fits = 40;
	expect((await end.run(60, 'camera', 'screen')).held).toEqual(['camera', 'screen']);
	// The one that went last comes back first.
	end.fits = 3000;
	expect((await end.run(90, 'camera', 'screen')).steps).toEqual(['camera,screen 64', 'camera 64', '64']);
});

test('a shared screen goes on when only the connection of the voice does not know how much fits', async () => {
	const end = new End(3000);
	await end.run(60, 'screen');
	end.quiet = true;
	end.fits = 40;
	await end.run(3, 'screen');
	end.fits = 3000;
	await end.run(90, 'screen');
	expect(await end.run(300, 'screen')).toMatchObject({ held: [], shown: 300 });
});

for (const why of ['the app wants it like that from now on', 'this browser never makes it bigger']) test(`a voice of 48 kilobits is not one that the line makes small: ${why}`, async () => {
	const end = new End(3000);
	if (why.startsWith('this browser')) end.givesVoice = 48;
	await end.run(30, 'camera');
	if (why.startsWith('the app')) await end.lets(48);
	end.fits = 40;
	expect((await end.run(20, 'camera')).held).toEqual(['camera']);
	end.fits = 3000;
	expect((await end.run(60, 'camera')).held).toEqual([]);
});

test('a late answer is not enough while there is a lot of room: the other side has the weak line', async () => {
	const end = new End(3000);
	await end.run(20, 'camera');
	end.answersWait = 3000;
	expect((await end.run(60, 'camera')).held).toEqual([]);
});

test('a far line is not a weak one', async () => {
	expect((await new End(900, 650).run(120, 'camera')).held).toEqual([]);
	const end = new End(900);
	await end.run(30, 'camera');
	end.answer = 650; // the network changed under the call
	expect((await end.run(120, 'camera')).held).toEqual([]);
});

test('a camera that was switched off is forgotten, and gets its chance when it is on again', async () => {
	const end = new End(50, 600);
	expect((await end.run(20, 'camera')).held).toEqual(['camera']);
	expect((await end.run(4)).held).toEqual([]);
	end.fits = 3000;
	expect(await end.run(30, 'camera')).toMatchObject({ held: [], late: 0 });
});

test('when the other one says that the words come in pieces the pictures go at once, and are back by themselves', async () => {
	const end = new End(3000);
	await end.run(60, 'camera', 'screen');
	end.says = true;
	end.fits = 50; end.answer = 600;
	expect((await end.run(3, 'camera', 'screen')).held).toEqual(['camera', 'screen']);
	expect((await end.run(60, 'camera', 'screen')).late).toBeLessThan(8);
	end.fits = 3000; end.answer = 40;
	expect((await end.run(90, 'camera', 'screen')).held).toEqual([]);
});

test('a voice that no browser makes smaller gets small as soon as the other one says that the words come in pieces', async () => {
	const end = new End(3000, 40, 'firefox');
	await end.run(60);
	end.says = true;
	end.fits = 50; end.answer = 600;
	expect((await end.run(5)).most).toBe(16);
	expect((await end.run(20)).late).toBeLessThan(8);
});

test('when the words of the other one come in pieces the own pictures go as well: they may be in the way', async () => {
	const end = new End(3000);
	await end.run(60, 'camera');
	end.madeUp = 0.8;
	expect((await end.run(1, 'camera')).held).toEqual(['camera']);
	expect((await end.run(120, 'camera')).held).toEqual(['camera']); // for as long as that lasts
	end.madeUp = 0.02;
	expect((await end.run(300, 'camera')).held).toEqual([]);
});

test('a microphone over there that gives nothing any more is not a weak line', async () => {
	const end = new End(3000);
	await end.run(60, 'camera');
	end.silentThere = true;
	expect(await end.run(60, 'camera')).toMatchObject({ held: [], shown: 60, asked: 0 });
});

test('a line that has been full for minutes is not taken for one that is far away', async () => {
	const end = new End(3000);
	await end.run(60, 'camera');
	end.answersWait = 3000; end.fits = 100;
	expect(await end.run(400, 'camera')).toMatchObject({ held: ['camera'], tries: 0 });
});
