/**
 * pictureReceiver.ts: shows the pictures of one camera or screen of somebody else. A picture is mostly a
 * small change of the one before it, so they are put in order, wait a moment for one that was overtaken,
 * and when one is really lost nothing is shown until the next full picture.
 */
import { ensureVideoCodecGlDisplay } from './mediaCapabilities';
import { hasWebCodecs, type ReassembledFrame } from './pictureWire';

export interface PictureReceiverHost {
	/** How long a picture waits before it is shown: it evens out what comes in bursts. 0: not at all. */
	readonly waitMs: number;
	/** After this long without a full picture the ones that wait for it are thrown away. */
	readonly giveUpMs: number;
	/** Pictures are missing, or the first one: only a full one helps. */
	needFull(): void;
	/** The numbers begin again: pieces of unfinished pictures belong to the row before. */
	forgetPieces(): void;
	show(stream: MediaStream): void;
	countDecoded(): void;
	fail(error: unknown): void;
}

interface Waiting extends ReassembledFrame { cameAt: number }

const MOST_WAITING = 24;
/** The server may swap pictures that were sent at the same moment: so long is waited for the one before. */
const OVERTAKEN_MS = 250;
/** Numbers start again when a camera starts again. One that is only late comes shortly after the newer ones. */
const LATE_MS = 1_000;
const FAR_BACK = 64;
const PAINT_AGAIN_MS = 400;

export class PictureReceiver {
	private waiting: Waiting[] = [];
	private last: number | null = null;
	private newestAt = 0;
	private decoder: any = null;
	private configured = '';
	private canvas: HTMLCanvasElement | null = null;
	private ctx: CanvasRenderingContext2D | null = null;
	private stream: MediaStream | null = null;
	private paintedAt = 0;
	/** Number of the next picture for the decoder, and those of them that are not shown. */
	private taken = 0;
	private readonly unseen = new Set<number>();
	private hiding = false;
	private closed = false;

	constructor(private readonly host: PictureReceiverHost) {}

	/** Whether this one begins a new row of numbers. */
	private startsAgain(frame: ReassembledFrame, now: number): boolean {
		const { last } = this;
		return last !== null && frame.keyFrame && frame.seq <= last && (frame.seq === 0 || frame.seq < last - FAR_BACK || now - this.newestAt > LATE_MS);
	}

	push(frame: ReassembledFrame, now = performance.now()): void {
		// Without a GL display WebKitGTK ends the whole web process instead of reporting an error.
		if (this.closed || !hasWebCodecs() || !ensureVideoCodecGlDisplay()) return;
		if (this.startsAgain(frame, now)) {
			this.waiting = [];
			this.last = null;
			this.configured = '';
			this.host.forgetPieces();
		} else if (this.last !== null && frame.seq <= this.last) return; // its turn is over
		const at = this.waiting.findIndex((other) => other.seq >= frame.seq);
		if (at < 0) this.newestAt = now;
		if (this.waiting[at]?.seq === frame.seq) return;
		this.waiting.splice(at < 0 ? this.waiting.length : at, 0, { ...frame, cameAt: now });
		if (this.waiting.length > MOST_WAITING) this.skipAhead();
		this.play(now);
	}

	get isWaiting(): boolean { return this.waiting.length > 0; }

	/** Shows what is due. */
	play(now = performance.now()): void {
		while (!this.closed && this.waiting.length) {
			const [next] = this.waiting;
			if (!next.keyFrame && (this.last === null || next.seq !== this.last + 1)) {
				if (this.waiting.some((frame) => frame.keyFrame)) { this.skipAhead(); continue; }
				const waited = now - next.cameAt;
				if (this.last === null || waited > OVERTAKEN_MS) this.host.needFull();
				if (waited > this.host.giveUpMs) this.waiting = [];
				return;
			}
			if (now < next.cameAt + this.host.waitMs || this.decoder?.decodeQueueSize > MOST_WAITING / 2) return;
			this.waiting.shift();
			this.decode(next);
		}
	}

	/** On to the newest full picture; without one, what waits is of no use. */
	private skipAhead(): void {
		const full = this.waiting.findLastIndex((frame) => frame.keyFrame);
		this.waiting.splice(0, full > 0 ? full : this.waiting.length);
		if (!this.waiting.length) this.host.needFull();
	}

	private decode(frame: ReassembledFrame): void {
		try {
			const decoder = this.decoder ??= this.newDecoder();
			const settings = `${frame.codec} ${frame.width}x${frame.height}`;
			if (frame.codec && settings !== this.configured && (frame.keyFrame || !this.configured)) {
				// VideoDecoderConfig names these codedWidth and codedHeight. Chromium decodes VP8
				// without them; WebKitGTK reports "Decode error" on every frame.
				decoder.configure({ codec: frame.codec, codedWidth: frame.width || 640, codedHeight: frame.height || 360 });
				this.configured = settings;
			}
			// The same picture once more is blurry at first. Whoever has the one before it has a sharper one already.
			this.hiding = Boolean(frame.again) && (frame.keyFrame ? this.stream !== null && this.last === frame.seq - 1 : this.hiding);
			if (this.hiding) this.unseen.add(this.taken);
			decoder.decode(new (globalThis as any).EncodedVideoChunk({ type: frame.keyFrame ? 'key' : 'delta', timestamp: this.taken++, data: frame.frame }));
			this.last = frame.seq;
		} catch (error) {
			this.host.fail(error);
		}
	}

	private newDecoder(): any {
		const decoder: any = new (globalThis as any).VideoDecoder({
			output: (picture: any) => {
				if (this.closed || this.decoder !== decoder || this.unseen.delete(picture.timestamp)) picture.close();
				else this.paint(picture);
				this.host.countDecoded();
			},
			error: (error: unknown) => {
				// Mostly a change without the picture it belongs to: the next full picture starts clean.
				this.host.fail(error);
				if (this.decoder !== decoder) return;
				this.decoder = null;
				this.configured = '';
				this.waiting = [];
				this.last = null;
				try { decoder.close(); } catch { /* closed already */ }
				if (!this.closed) this.host.needFull();
			}
		});
		return decoder;
	}

	private paint(picture: any): void {
		if (!this.canvas && typeof document !== 'undefined') {
			this.canvas = document.createElement('canvas');
			this.ctx = this.canvas.getContext('2d');
		}
		const { canvas, ctx } = this;
		if (canvas && ctx) {
			const width = picture.displayWidth || picture.codedWidth || 640, height = picture.displayHeight || picture.codedHeight || 360;
			if (canvas.width !== width) canvas.width = width;
			if (canvas.height !== height) canvas.height = height;
			try { ctx.drawImage(picture, 0, 0, width, height); } catch { /* the next one */ }
			this.paintedAt = performance.now();
		}
		try { picture.close(); } catch { /* closed already */ }
		// Always the canvas itself. A MediaStreamTrackGenerator that nobody writes to stays black (field reports of August 2026).
		if (canvas && !this.stream && typeof canvas.captureStream === 'function') {
			this.stream = canvas.captureStream(30);
			this.host.show(this.stream);
		}
	}

	/** A <video> that shows this stream from now on only gets what is painted from now on. For a screen that stands still. */
	paintAgain(now = performance.now()): void {
		if (this.stream && now - this.paintedAt > PAINT_AGAIN_MS) this.ctx?.drawImage(this.canvas!, 0, 0, 1, 1, 0, 0, 1, 1);
	}

	/** Nothing comes for a while. The next picture is a full one. */
	rest(): void {
		this.waiting = [];
		this.last = null;
	}

	close(): void {
		this.closed = true;
		this.waiting = [];
		try { this.decoder?.close(); } catch { /* closed already */ }
		this.decoder = null;
		this.stream?.getTracks().forEach((track) => track.stop());
	}
}
