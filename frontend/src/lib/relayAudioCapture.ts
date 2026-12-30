import OpusRecorder from 'opus-recorder';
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

/** One piece of a voice. `goesOn`: the first one of a stream that goes on with the same voice in another shape. */
type Emit = (page: Uint8Array, seq: number, goesOn?: boolean) => void;
interface Capture {
	track: MediaStreamTrack;
	shape: VoiceShape;
	source: MediaStreamAudioSourceNode;
	recorder: OpusRecorder;
	records: boolean;
	ready: Promise<void>;
	cancel: () => void;
}

/** One borrowed audio track, one encoder. Never acquires or stops a microphone.
 * Source identity and cancellation are synchronous even while initialization
 * waits on a worklet/worker. Every callback belongs to one capture generation.
 */
export class RelayAudioCapture {
	private current: Capture | null = null;
	/** The shape before. It goes on until the new one records, so that no word is lost in between. */
	private before: Capture | null = null;
	constructor(private readonly createRecorder: RecorderFactory = config => new OpusRecorder(config)) {}

	start(ctx: AudioContext, track: MediaStreamTrack, emit: Emit, shape: VoiceShape = 'full'): Promise<void> {
		const running = this.current;
		if (running?.track === track && running.shape === shape) return running.ready;
		if (track.kind !== 'audio' || track.readyState !== 'live') { this.stop(); return Promise.resolve(); }
		if (running?.track !== track) this.stop();
		else if (running.records) this.before = running;
		else this.retire(running);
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
		const capture: Capture = { track, shape, source, recorder, records: false, ready: Promise.resolve(), cancel };
		this.current = capture;
		let seq = 0;
		recorder.ondataavailable = page => {
			if ((this.current !== capture && this.before !== capture) || track.readyState !== 'live') return;
			emit(page, seq, goesOn && seq === 0);
			seq++;
		};
		const initialize = recorder.initialize;
		// close() before initEncoder completes is insufficient: dispose the
		// late-created encoder too, even when the caller has already left.
		void initialize.then(() => {
			if (this.current !== capture) this.close(capture);
		}, () => {});
		let timer: ReturnType<typeof setTimeout>;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error('Relay audio encoder initialization timed out')), 10000);
		});
		const run = async () => {
			await initialize;
			if (this.current !== capture) return;
			try { await recorder.start(); }
			finally { if (this.current !== capture) this.close(capture); }
			if (this.current !== capture) return;
			capture.records = true;
			const before = this.before;
			this.before = null;
			this.retire(before);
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
		if (!capture) return;
		capture.cancel();
		capture.recorder.ondataavailable = () => {};
		this.close(capture);
	}

	private close(capture: Capture): void {
		// Live calls discard final pages on mute/leave; flushing via stop()
		// would retain a worker waiter and emit buffered speech after mute.
		try { void capture.recorder.close().catch(() => {}); } catch { /* partially initialized */ }
		// After the recorder: its close() disconnects the source itself, which
		// would undo the parking that keeps WebKitGTK from queueing its audio.
		retireStreamSource(capture.source);
	}
}
