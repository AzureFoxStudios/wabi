/**
 * pictureSender.ts: takes the pictures of one camera or shared screen and makes them as small as the call
 * can carry. A <video> nobody sees plays the source; a clock says when it is time for the next picture,
 * which goes through a canvas into the encoder. What comes out waits here in pieces until the lane has
 * room for it (wabidbVideoLane.ts), and no new picture is made while the last one still waits.
 */
import { splitFrameIntoChunks, type WabidbMediaEnvelope } from './pictureWire';
import { PER_KILOBIT, PIECE_WORDS, STEPS, type PictureKind, type PictureStep } from './pictureBrake';
import { startPictureClock, type PictureClock } from './pictureClock';
import { putStream } from './mediaStreamBinding';

export interface PictureSenderHost {
	readonly sessionId: string;
	readonly userId: string;
	canSend(): boolean;
	/** Bytes of a picture that may go in one piece. */
	pieceSize(): number;
	/** What waits is held up by the line, and not only by the pace. */
	lineIsFull(): boolean;
	/** There are pieces to send, or time has passed. */
	goOn(): void;
	/** Says something about a picture without sending one; older apps read it as "switched off". */
	say(words: Partial<WabidbMediaEnvelope>): void;
	fail(error: unknown): void;
	count(source: PictureKind, what: 'framesEncoded' | 'encodeErrors'): void;
}

const CODECS = ['vp8', 'vp09.00.10.08', 'avc1.42E01E', 'avc1.42001f'];
/** Everything after a full picture builds on it. Who has none asks for one; for the apps that cannot ask one goes out this often. */
const FULL_EVERY_MS: Record<PictureKind, number> = { camera: 3_000, screen: 8_000 };
/** The same for a screen on which nothing changes. */
const STILL_FULL_EVERY_MS = 30_000;
/** A screen that stands still is blurry at first and gets sharp with this many more pictures of it. */
const SHARP_AFTER = 14;
const SHARP_SOON_MS = 1_500;
const NEW_ENCODER_AFTER_MS = 10_000;

/** The size for a source: its own shape, as many points as the step has, never made bigger. */
export function sizeFor(step: Pick<PictureStep, 'width' | 'height'>, width: number, height: number): { width: number; height: number } {
	if (!(width > 0 && height > 0)) return { width: step.width, height: step.height };
	const scale = Math.min(1, Math.sqrt((step.width * step.height) / (width * height)));
	const even = (side: number) => Math.max(2, Math.round((side * scale) / 2) * 2);
	return { width: even(width), height: even(height) };
}

export class PictureSender {
	/** Pieces that were not sent yet, in order. */
	readonly waiting: WabidbMediaEnvelope[] = [];
	/** Pictures that were due since the last look, and those of them that had to wait for the line or the computer. */
	due = 0;
	held = 0;
	/** The step in use; null while the line has no room for this picture at all. */
	step: PictureStep | null;
	/** What the others are told about it. */
	weak: 'small' | 'still' | null = null;

	private kilobits: number;
	private stream: MediaStream | null = null;
	private video: HTMLVideoElement | null = null;
	private canvas: HTMLCanvasElement | null = null;
	private ctx: CanvasRenderingContext2D | null = null;
	private encoder: any = null;
	private encoderSince = -Infinity;
	private codec = CODECS[0];
	private live = true;
	private clock: PictureClock | null = null;
	private active = false;
	private stopped = false;

	/** Number of the next picture that comes out of the encoder. */
	private seq = 0;
	private startedAt = 0;
	private takenAt = -Infinity;
	private fullAt = -Infinity;
	/** Bytes of the last full picture on the line. */
	private fullBytes = 0;
	private fullWanted = true;
	private asked = false;
	/** A picture was lost on this side: what builds on it is useless until the next full one. */
	private broken = false;
	/** The settings changed since the last picture. */
	private changed = false;
	/** Points of the largest picture so far. */
	private largest = 0;
	/** The source has something that was not sent yet. */
	private fresh = false;
	private sharpen = 0;
	/** Since a full picture that showed nothing new; and the ones of these that are in the encoder. */
	private again = false;
	private readonly repeats = new Set<number>();
	/** Whether this browser counts the pictures of a <video>, and the last count. */
	private counts = false;
	private counted = 0;
	private newAt = 0;
	private announced = false;
	private sourceShape = '';
	private firstLogged = false;

	/** Shape of the last picture that went out, also from another camera, in place of which this one comes. */
	private shape: number;

	constructor(readonly source: PictureKind, private readonly host: PictureSenderHost, first: { step: PictureStep; kilobits: number } | null, before?: PictureSender) {
		this.step = first?.step ?? null;
		this.kilobits = first?.kilobits ?? 0;
		this.shape = before?.shape ?? 0;
		this.largest = before?.largest ?? 0;
	}

	owns(stream: MediaStream): boolean { return this.stream === stream; }

	async start(stream: MediaStream): Promise<void> {
		if (this.active) return;
		this.stream = stream; // its own even while the codec is looked for
		const check = () => { if (this.stopped) throw new DOMException('Video sender stopped', 'AbortError'); };
		check();
		const found = await this.findCodec();
		check();
		if (!found) throw new Error('No supported video codec for WebCodecs encoder');
		this.encoder = this.newEncoder();
		if (typeof document !== 'undefined') {
			this.video = document.createElement('video');
			this.video.muted = true;
			this.video.playsInline = true;
			putStream(this.video, stream);
			void this.video.play().catch(() => undefined); // a source that shows nothing yet holds this up
			this.canvas = document.createElement('canvas');
			this.canvas.width = this.canvas.height = 0;
			this.ctx = this.canvas.getContext('2d');
			this.announceNew();
		}
		this.startedAt = performance.now();
		this.active = true;
		this.clock = startPictureClock(() => this.tick(), this.pause());
	}

	/** Every picture at once, and no more bits than the line was found to carry. */
	private settings(size: { width: number; height: number }, step: PictureStep, kilobits: number): any {
		return {
			codec: this.codec, width: size.width, height: size.height, framerate: step.fps, bitrate: kilobits * 1000,
			...(this.live && { latencyMode: 'realtime', bitrateMode: 'constant' }),
			...(this.source === 'screen' && { contentHint: 'text' }) // gets sharp in half the time
		};
	}

	private async findCodec(): Promise<boolean> {
		const [step] = STEPS[this.source];
		for (const codec of CODECS) for (const live of [true, false]) {
			Object.assign(this, { codec, live });
			try {
				if ((await (globalThis as any).VideoEncoder.isConfigSupported(this.settings(step, step, step.most))).supported) return true;
			} catch { /* the next one */ }
		}
		return false;
	}

	private newEncoder(): any {
		this.encoderSince = performance.now();
		return new (globalThis as any).VideoEncoder({
			output: (chunk: any) => this.onChunk(chunk),
			error: (error: unknown) => {
				this.host.count(this.source, 'encodeErrors');
				this.host.fail(error);
				this.encoder = null; // it is closed after that
				this.renewEncoder();
			}
		});
	}

	/** One that did not last either is not followed at once. */
	private renewEncoder(): void {
		if (this.stopped || performance.now() - this.encoderSince < NEW_ENCODER_AFTER_MS) return;
		this.encoder = this.newEncoder();
		this.changed = this.fullWanted = true;
	}

	/** Browsers that do not count pictures say when they show one, but only while somebody looks at the page. */
	private announceNew(): void {
		const video = this.video as any;
		if (typeof video?.requestVideoFrameCallback !== 'function') return;
		const next = () => { if (!this.stopped) { this.announced = true; video.requestVideoFrameCallback(next); } };
		video.requestVideoFrameCallback(next);
	}

	private pause(): number { return Math.min(200, 1000 / (this.step?.fps ?? 5)); }

	/** Uses this step from now on; null: there is no room, the picture is taken away until there is. */
	use(plan: { step: PictureStep; kilobits: number } | null): void {
		if (!plan) {
			if (!this.step) return;
			this.step = null;
			this.drop();
			this.clock?.every(this.pause());
			this.sayPaused();
			return;
		}
		const same = plan.step === this.step;
		if (same && Math.abs(plan.kilobits - this.kilobits) < this.kilobits * 0.15) return;
		if (!this.step) this.fullWanted = true; // the others have nothing to build on
		this.step = plan.step;
		this.kilobits = plan.kilobits;
		this.changed = true;
		if (!same) this.clock?.every(this.pause());
	}

	private sayPaused(): void { this.host.say({ source: this.source, why: 'line' }); }

	/** Somebody has nothing to build on. `unless`: when a full one went out less than so many ms ago, they have it. */
	askedForFull(unless = 0): void {
		if (!this.step) this.sayPaused();
		else if (performance.now() - this.fullAt >= unless) this.asked = true;
	}

	/** What waits is not sent any more, and only a full picture can follow. */
	drop(): void {
		if (!this.waiting.length) return;
		this.waiting.length = 0;
		this.broken = this.fullWanted = true;
	}

	/** What is said about it has changed: that goes along with the next picture, also when it shows nothing new. */
	tell(weak: 'small' | 'still' | null): void {
		if (weak !== this.weak) this.sharpen = Math.max(this.sharpen, 1);
		this.weak = weak;
	}

	private tick(): void {
		if (!this.active) return;
		this.host.goOn();
		const { step } = this, now = performance.now();
		if (!this.encoder) this.renewEncoder();
		if (!step || !this.video || !this.encoder || !this.host.canSend()) return;
		if (now - this.takenAt < (1000 / step.fps) * 0.9 && !this.fullWanted) return;
		const isNew = this.hasNew(now);
		if (isNew === 'maybe' && this.source === 'screen') {
			// Worth a look. But it does not begin anew to get sharp, and is no reason for a full picture.
			this.sharpen = Math.max(this.sharpen, 1);
			// Right after a full one the next ones make it sharp. After that whoever watches has to see them.
			if (this.sharpen === 1 || now - this.fullAt > SHARP_SOON_MS) this.again = false;
		} else if (isNew) {
			this.fresh = true;
			if (this.source === 'screen') this.sharpen = SHARP_AFTER;
		}
		const sinceFull = now - this.fullAt;
		if (sinceFull > this.fullPause(this.fresh ? FULL_EVERY_MS[this.source] : STILL_FULL_EVERY_MS, 10) || (this.asked && sinceFull > this.fullPause(1_000, 2))) this.fullWanted = true;
		if (!this.fresh && !this.sharpen && !this.fullWanted) return;
		this.due++;
		if (this.waiting.length || this.encoder.encodeQueueSize > 1) {
			if (!this.waiting.length || this.host.lineIsFull()) this.held++;
			return;
		}
		this.take(now);
	}

	/** A full picture is big: the next one waits so many times as long as this one needs on the line. */
	private fullPause(least: number, times: number): number { return Math.max(least, times * 1000 * this.fullBytes / (this.kilobits * PER_KILOBIT)); }

	/** A screen that stands still gives nothing new. */
	private hasNew(now: number): boolean | 'maybe' {
		const count = this.video!.getVideoPlaybackQuality?.().totalVideoFrames ?? 0, moves = this.source === 'camera';
		if (count) this.counts = true;
		const sure = this.counts ? count !== this.counted : this.announced;
		// Behind another tab a count that stands still may only mean that nobody counts.
		const maybe = (moves || document.hidden === true) && (!this.counts || now - this.newAt > (moves ? 250 : 1000));
		if (sure || maybe) this.newAt = now;
		this.counted = count;
		this.announced = false;
		return sure || !maybe ? sure : 'maybe';
	}

	private take(now: number): void {
		const { video, canvas, ctx, step } = this;
		if (!video || !canvas || !ctx || !step) return;
		// A camera that was let go, because another one is about to come, gives black. The last picture stands on the canvas still, but only in the size it has.
		const gone = this.stream?.getTracks().some(({ kind, readyState }) => kind === 'video' && readyState === 'ended');
		const width = video.videoWidth, height = video.videoHeight;
		if (gone ? !canvas.width : !width || !height) return; // it has not begun yet
		try {
			const size = sizeFor(step, width, height), shape = `${width}x${height}`, settled = shape === this.sourceShape;
			this.sourceShape = shape;
			if (!gone && (size.width !== canvas.width || size.height !== canvas.height)) {
				if (this.seq && !settled) return; // a window that is being dragged larger: wait until it rests
				this.reshape(size);
			} else if (this.changed) this.configure();
			if (!gone) ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
			const full = this.fullWanted, timestamp = Math.round((now - this.startedAt) * 1000);
			if (this.fresh) this.again = false;
			else if (full) this.again = this.seq > 0;
			else this.sharpen--;
			if (full && this.source === 'screen') this.sharpen = SHARP_AFTER;
			if (this.again) this.repeats.add(timestamp);
			const frame = new (globalThis as any).VideoFrame(canvas, { timestamp, duration: Math.round(1_000_000 / step.fps) });
			this.encoder.encode(frame, { keyFrame: full });
			frame.close();
			this.takenAt = now;
			this.fresh = false;
			if (full) {
				this.fullWanted = this.asked = false;
				this.fullAt = now;
			}
			this.host.count(this.source, 'framesEncoded');
			if (!this.firstLogged) {
				this.firstLogged = true;
				console.info(`[WabidbVideoLane] first encoded frame (source=${this.source}, codec=${this.codec}, ${canvas.width}x${canvas.height})`);
			}
		} catch (error) {
			this.host.count(this.source, 'encodeErrors');
			this.host.fail(error);
		}
	}

	private reshape({ width, height }: { width: number; height: number }): void {
		const canvas = this.canvas!, before = this.shape, points = width * height;
		// Older apps draw everything into the first picture they got, its shape and its size: they begin anew with this one.
		if (before && (Math.abs(before / (width / height) - 1) > 0.05 || points > this.largest * 1.1)) {
			this.drop();
			this.host.say({ source: this.source, goesOn: true });
		}
		this.largest = Math.max(this.largest, points);
		canvas.width = width;
		canvas.height = height;
		this.configure();
		this.fullWanted = true;
	}

	private configure(): void {
		this.changed = false;
		this.encoder.configure(this.settings(this.canvas!, this.step!, this.kilobits));
	}

	private onChunk(chunk: any): void {
		if (!this.active || this.stopped) return;
		const full = chunk.type === 'key', again = this.repeats.delete(chunk.timestamp);
		// Not sent: then nobody has it, and what builds on it is of no use to them either.
		if (!this.host.canSend() || !this.step) { this.broken = true; return; }
		if (this.broken && !full) { this.fullWanted = true; return; }
		this.broken = false;
		try {
			const bytes = new Uint8Array(chunk.byteLength);
			chunk.copyTo(bytes);
			const pieces = splitFrameIntoChunks(this.host.sessionId, this.host.userId, this.seq++, bytes, {
				codec: this.codec, width: this.canvas?.width || this.step.width, height: this.canvas?.height || this.step.height,
				keyFrame: full, source: this.source, weak: this.weak ?? undefined, again
			}, this.host.pieceSize());
			if (this.canvas) this.shape = this.canvas.width / this.canvas.height;
			if (full) this.fullBytes = pieces.reduce((sum, { payload }) => sum + payload.length + PIECE_WORDS, 0);
			this.waiting.push(...pieces);
			this.host.goOn();
		} catch (error) {
			this.host.count(this.source, 'encodeErrors');
			this.host.fail(error);
		}
	}

	stop(): void {
		this.stopped = true;
		this.active = false;
		this.clock?.stop();
		this.clock = null;
		this.waiting.length = 0;
		try { this.encoder?.close(); } catch { /* closed already */ }
		this.encoder = null;
		if (this.video) this.video.srcObject = null;
		this.video = null;
		this.stream?.getTracks().forEach((track) => track.stop());
		this.stream = null;
		this.canvas = null;
		this.ctx = null;
	}
}
