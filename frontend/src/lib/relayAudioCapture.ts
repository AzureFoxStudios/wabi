import OpusRecorder from 'opus-recorder';
import { headerFirst } from './oggPages';
import { retireStreamSource } from './streamSourceRetire';

type RecorderFactory = (config: ConstructorParameters<typeof OpusRecorder>[0]) => OpusRecorder;

/** How a voice is packed. The thin one is for a weak line: it takes about 4 kB a second there instead of 15 and
 *  sounds like a good phone call. A piece holds three times as much of it, so it comes a little later. */
export type VoiceShape = 'full' | 'thin';
export const VOICE_SHAPES = {
	full: { encoderFrameSize: 20, maxFramesPerPage: 2 }, // 40ms, not the dependency's 800ms default
	thin: { encoderFrameSize: 60, maxFramesPerPage: 2, encoderBitRate: 13_000, encoderApplication: 2048 /* speech */ }
};
/** How many ms of a voice there are in one piece. */
export const pieceMsOf = (shape: VoiceShape): number => VOICE_SHAPES[shape].encoderFrameSize * VOICE_SHAPES[shape].maxFramesPerPage;

/** Below this peak nobody speaks. The player at the other end takes it for a pause as well. */
const QUIET = 0.01;
/** A third of a second at 48 kHz: one piece of a thin voice and what was before it, so that the end of a word is no pause. */
const LISTENS_BACK = 16_384;
/** Between two words this is enough to change the shape. Whoever does not stop talking changes in the middle of one. */
const PAUSE_S = 0.1;
const PAUSE_AT_LATEST_S = 2;
/** An encoder that does not finish what it has begun is not waited for any longer. */
const FINISHES_IN_MS = 500;
/** Of the pieces in which nobody speaks one in so many goes out, about one a second: they say that the microphone is on. */
const ONE_IN = 8;
/** So much of what was said before the head of a voice was there still goes out behind it. More would only come late. */
const EARLY_MS = 200;

/** One piece of a voice. `goesOn`: the first one of a stream that goes on with the same voice in another shape. */
type Emit = (page: Uint8Array, seq: number, goesOn?: boolean) => void;
interface Capture {
	ctx: AudioContext;
	track: MediaStreamTrack;
	shape: VoiceShape;
	source: MediaStreamAudioSourceNode;
	recorder: OpusRecorder;
	/** Only for a thin voice. */
	ear: Ear | null;
	send: (page: Uint8Array) => void;
	/** Its pieces go out. What comes of it before that is held. */
	sends: boolean;
	held: Uint8Array[];
	/** Since when it could take over from the shape before, and whether it waits for a pause to do so. */
	readyAt: number | null;
	inAPause: boolean;
	/** The new shape has taken over; what this one has begun still comes. */
	leaves: boolean;
	over: boolean;
	ready: Promise<void>;
	cancel: () => void;
}

/** One borrowed audio track, one encoder. Never acquires or stops a microphone.
 * Source identity and cancellation are synchronous even while initialization
 * waits on a worklet/worker. Every callback belongs to one capture generation.
 */
export class RelayAudioCapture {
	private current: Capture | null = null;
	/** The shape before. It goes on until the new one takes over at the end of one of its pieces, so that no word is lost. */
	private before: Capture | null = null;
	constructor(private readonly createRecorder: RecorderFactory = config => new OpusRecorder(config)) {}

	/** It goes out here, or begins to. */
	get runs(): boolean { return this.current !== null; }

	/** `inAPause`: another shape waits until nobody speaks. A thin voice needs a longer reserve at the other end, and there nobody hears it grow. */
	start(ctx: AudioContext, track: MediaStreamTrack, emit: Emit, shape: VoiceShape = 'full', inAPause = false): Promise<void> {
		const running = this.current;
		if (running?.track === track && running.shape === shape) return running.ready;
		if (track.kind !== 'audio' || track.readyState !== 'live') { this.stop(); return Promise.resolve(); }
		if (running?.track === track && this.before?.shape === shape && !this.before.leaves) { // it has not changed yet
			this.retire(running);
			this.stay();
			return this.current!.ready;
		}
		if (running?.track === track && running.sends && running.readyAt !== null) this.before = running;
		else this.stop();
		const goesOn = this.before !== null;
		// A one-track view is intentional: MediaStreamAudioSourceNode chooses a
		// track at construction and does NOT follow later stream.addTrack calls.
		const source = ctx.createMediaStreamSource(new MediaStream([track]));
		let recorder: OpusRecorder;
		try {
			recorder = this.createRecorder({
				sourceNode: source,
				numberOfChannels: 1,
				encoderSampleRate: 48000,
				...VOICE_SHAPES[shape],
				bufferLength: 1024,
				monitorGain: 0,
				streamPages: true,
				encoderPath: new URL('opus-recorder/dist/encoderWorker.min.js', import.meta.url).href
			});
		} catch (error) {
			retireStreamSource(source);
			this.stay();
			throw error;
		}
		let cancel!: () => void;
		const cancelled = new Promise<void>(resolve => { cancel = resolve; });
		let seq = 0;
		const send = (page: Uint8Array) => { emit(page, seq, goesOn && seq === 0); seq++; };
		const ear = shape === 'thin' ? new Ear(ctx, source) : null;
		const capture: Capture = {
			ctx, track, shape, source, recorder, ear, sends: !goesOn, held: [],
			send: headerFirst(ear ? leavingPausesOut(ear, send) : send, Math.ceil(EARLY_MS / pieceMsOf(shape))),
			readyAt: null, inAPause, leaves: false, over: false, ready: Promise.resolve(), cancel
		};
		this.current = capture;
		recorder.ondataavailable = page => {
			if (capture.over || track.readyState !== 'live') return;
			if (!capture.sends) { capture.held.push(page); return; }
			capture.send(page);
			if (this.before === capture && !capture.leaves) this.takeOverNow(capture);
		};
		// It hears nothing until it takes over.
		if (goesOn) recorder.onstart = () => { void recorder.pause(); };
		const initialize = recorder.initialize;
		// close() before initEncoder completes is insufficient: dispose the
		// late-created encoder too, even when the caller has already left.
		void initialize.then(() => {
			if (capture.over) this.close(capture);
		}, () => {});
		let timer: ReturnType<typeof setTimeout>;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error('Relay audio encoder initialization timed out')), 10000);
		});
		const run = async () => {
			await initialize;
			if (capture.over) return;
			try { await recorder.start(); }
			finally { if (capture.over) this.close(capture); }
			capture.readyAt = ctx.currentTime;
		};
		capture.ready = Promise.race([run(), cancelled, timeout]).catch(error => {
			if (this.current === capture) {
				this.retire(capture);
				this.stay();
			}
			throw error;
		}).finally(() => clearTimeout(timer));
		return capture.ready;
	}

	/** `from` has just sent a whole piece: the new shape goes on from here, when it is ready and it is a good moment. */
	private takeOverNow(from: Capture): void {
		const to = this.current;
		if (!to || to.readyAt === null) return;
		if (to.inAPause && to.ctx.currentTime - to.readyAt < PAUSE_AT_LATEST_S && !to.ear?.quietFor(PAUSE_S)) return;
		from.leaves = true;
		// In one move, so that both hear every sample once. What the old one has begun still comes, all but its last frame.
		const rest = from.recorder.pause(true);
		to.recorder.resume();
		const late = new Promise(resolve => { setTimeout(resolve, FINISHES_IN_MS); });
		void Promise.race([rest, late]).catch(() => {}).then(() => {
			if (this.before === from) this.before = null;
			this.retire(from);
			if (to.over) return;
			to.sends = true;
			for (const page of to.held.splice(0)) to.send(page);
		});
	}

	/** The new shape did not come about: the voice stays as it was, if there was one. */
	private stay(): void {
		this.current = this.before;
		this.before = null;
	}

	stop(): void {
		const captures = [this.before, this.current];
		this.before = this.current = null; // invalidate emission BEFORE any asynchronous cleanup
		for (const capture of captures) this.retire(capture);
	}

	private retire(capture: Capture | null): void {
		if (!capture || capture.over) return;
		capture.over = true;
		capture.cancel();
		capture.recorder.ondataavailable = () => {};
		this.close(capture);
	}

	private close(capture: Capture): void {
		// Live calls discard final pages on mute/leave: by now nobody listens to
		// what comes of it. But stop() before close(): only that takes the encoder
		// out of the memory that all recorders of a page share, and it is full
		// after two hundred of them.
		try {
			void capture.recorder.stop().catch(() => {});
			void capture.recorder.close().catch(() => {});
		} catch { /* partially initialized */ }
		// After the recorder: its close() disconnects the source itself, which
		// would undo the parking that keeps WebKitGTK from queueing its audio.
		retireStreamSource(capture.source);
	}
}

/** What a microphone heard last. */
class Ear {
	private readonly analyser: AnalyserNode;
	private readonly heard: Float32Array<ArrayBuffer>;
	private readonly since: number;
	private hears = false;
	private lookedAt = -Infinity;

	constructor(private readonly ctx: AudioContext, source: MediaStreamAudioSourceNode) {
		this.analyser = ctx.createAnalyser();
		this.analyser.fftSize = LISTENS_BACK;
		this.heard = new Float32Array(LISTENS_BACK);
		this.since = ctx.currentTime;
		source.connect(this.analyser);
	}

	/** Nobody spoke for the last so many seconds. */
	quietFor(seconds: number): boolean {
		if (this.ctx.currentTime - this.since < seconds) return false;
		return this.isQuiet(Math.min(LISTENS_BACK, Math.round(seconds * this.ctx.sampleRate)));
	}

	/** Nobody spoke in the piece that has just come, nor right before it. When the pieces do not come evenly this window was
	 *  busy, and nobody knows what is in them. */
	pieceIsQuiet(): boolean {
		const now = this.ctx.currentTime, since = now - this.lookedAt;
		this.lookedAt = now;
		return this.isQuiet(LISTENS_BACK) && since > 0.06 && since < 0.2;
	}

	private isQuiet(samples: number): boolean {
		this.analyser.getFloatTimeDomainData(this.heard);
		let peak = 0;
		for (let i = LISTENS_BACK - samples; i < LISTENS_BACK; i++) peak = Math.max(peak, Math.abs(this.heard[i]));
		this.hears ||= peak > 0; // one that never heard anything may be broken
		return this.hears && peak < QUIET;
	}
}

/** On a weak line an open microphone in a quiet room takes nearly as much as a voice. So the pieces in which nobody speaks
 *  stay here, all but one a second. The last one before a word goes out with it: a word begins softly. Both in one packet, because
 *  the server may swap two that are sent at the same moment. */
function leavingPausesOut(ear: Ear, send: (page: Uint8Array) => void): (page: Uint8Array) => void {
	let pages = 0, left = 0, last: Uint8Array | null = null;
	return page => {
		const quiet = ear.pieceIsQuiet();
		if (++pages > 2 && quiet && ++left % ONE_IN) { last = page; return; } // the first two are the header
		const whole = last && !quiet ? new Uint8Array([...last, ...page]) : page;
		if (!quiet) left = 0;
		last = null;
		send(whole);
	};
}
