/** One file of a recording: what is mixed into it, the browser's recorder, and where the pieces go. */
import { PRESETS, mimeCandidates, type CallRecordingMode, type CallRecordingPreset, type CallRecordingSnapshot, type FinishedFile } from './callRecordingTypes';
import { RecordingAudioMixer, type RecordingAudioInputResolver } from './callRecordingAudio';
import { RecordingVideoComposer } from './callRecordingVideo';
import { RecordingKeeper } from './callRecordingKeep';
import { DesktopRecordingFile } from './tauri-recording';
import { extensionFromMimeType } from './callRecordingUtils';
import { roomForLength, withLength, type LengthSpot } from './webmLength';

/** So much is lost at most when the page dies. */
const PIECE_MS = 1000;

/** The device takes no more, and memory is no place for an hour of pictures. */
export class NoRoom extends Error {}
/** The recorder ran and gave nothing. An empty file is no recording. */
export class NothingRecorded extends Error {}

export interface RecordingFileOptions {
	id: string;
	mode: CallRecordingMode;
	preset: CallRecordingPreset;
	/** The name of the file, once it is clear which kind it is. */
	name(extension: string): string;
	resolveInputs: RecordingAudioInputResolver;
	respectLocalMute: boolean | null;
	compressorEnabled: boolean;
	owner: string;
	startedAt: number;
	snapshot: CallRecordingSnapshot;
	/** The browser stopped recording by itself. */
	broken(error: unknown): void;
}

/** Sets a recorder going with the best kind that this browser really takes; some only say so. */
function startRecorder(stream: MediaStream, mode: CallRecordingMode, preset: CallRecordingPreset, listen: (recorder: MediaRecorder) => void): MediaRecorder {
	const { audioBitsPerSecond, videoBitsPerSecond } = PRESETS[preset];
	let refused: unknown = null;
	for (const mimeType of [...mimeCandidates(mode, PRESETS[preset]).filter((type) => MediaRecorder.isTypeSupported(type)), undefined]) {
		try {
			const recorder = new MediaRecorder(stream, { audioBitsPerSecond, ...(mode === 'video' ? { videoBitsPerSecond } : {}), ...(mimeType ? { mimeType } : {}) });
			listen(recorder);
			recorder.start(PIECE_MS);
			return recorder;
		} catch (error) {
			refused = error;
		}
	}
	throw refused;
}

export class RecordingFile {
	readonly id: string;
	private readonly mixer: RecordingAudioMixer;
	private readonly composer: RecordingVideoComposer | null = null;
	private readonly recorder: MediaRecorder;
	private readonly stopped: Promise<void>;
	private halted = false;
	private taken = 0;
	private keeper: RecordingKeeper | null = null;
	private desktop: DesktopRecordingFile | null = null;
	private readonly places: Promise<void>;
	private readonly fileName: string;
	private pieces: Promise<void>;
	private spot: LengthSpot | null = null;
	private recordedMs = 0;
	private since = Date.now();

	constructor(private readonly options: RecordingFileOptions) {
		this.id = options.id;
		this.mixer = new RecordingAudioMixer(options.resolveInputs, options.respectLocalMute, options.compressorEnabled);
		try {
			this.mixer.sync(options.snapshot);
			const tracks = [...this.mixer.getOutputStream().getAudioTracks()];
			if (options.mode === 'video') {
				this.composer = new RecordingVideoComposer(PRESETS[options.preset]);
				this.composer.sync(options.snapshot);
				this.composer.start();
				tracks.unshift(...this.composer.getStream().getVideoTracks());
			}
			let stopped!: () => void;
			this.stopped = new Promise((resolve) => { stopped = resolve; });
			this.recorder = startRecorder(new MediaStream(tracks), options.mode, options.preset, (recorder) => {
				recorder.ondataavailable = ({ data }) => { if (data.size) this.take(data); };
				recorder.onerror = (event) => { if (recorder === this.recorder) this.breakOff((event as Event & { error?: unknown }).error ?? event); };
				recorder.onstop = () => { if (recorder !== this.recorder) return; stopped(); this.breakOff('stopped'); };
			});
		} catch (error) {
			this.dispose();
			throw error;
		}
		const mimeType = this.recorder.mimeType || (options.mode === 'video' ? 'video/webm' : 'audio/webm');
		this.fileName = options.name(extensionFromMimeType(options.mode, mimeType));
		this.places = this.makePlaces(mimeType);
		this.pieces = this.places;
	}

	private async makePlaces(mimeType: string): Promise<void> {
		const { owner, startedAt } = this.options;
		[this.keeper, this.desktop] = await Promise.all([
			RecordingKeeper.start({ id: `${this.id}-${crypto.randomUUID?.() ?? `${startedAt}-${Math.random()}`}`, owner, fileName: this.fileName, mimeType, startedAt }),
			DesktopRecordingFile.start(this.fileName)
		]);
		if (!this.desktop) return;
		this.keeper.correct({ path: this.desktop.path });
		// After a crash the next page goes by this: a file that lacks something is not the recording.
		this.desktop.onfailure = () => this.keeper!.correct({ path: null });
	}

	/** One after the other, the first with room for the length. */
	private take(piece: Blob): void {
		const first = this.taken++ === 0;
		this.pieces = this.pieces.then(async () => {
			const room = first ? roomForLength(new Uint8Array(await piece.arrayBuffer())) : null;
			this.spot ??= room?.spot ?? null;
			const whole = room ? new Blob([room.first], { type: piece.type }) : piece;
			this.keeper!.add(whole);
			this.desktop?.add(whole);
			if (this.keeper!.full) this.breakOff(new NoRoom('The storage takes no more.'));
		});
	}

	private breakOff(why: unknown): void {
		if (this.halted) return;
		this.options.broken(why);
	}

	sync(snapshot: CallRecordingSnapshot): void {
		this.mixer.sync(snapshot);
		this.mixer.keepAwake();
		this.composer?.sync(snapshot);
	}

	pause(): void {
		if (this.recorder.state !== 'recording') return;
		this.recorder.pause();
		this.recordedMs += Date.now() - this.since;
	}
	resume(): void {
		if (this.recorder.state !== 'paused') return;
		this.recorder.resume();
		this.since = Date.now();
	}
	halt(): void {
		if (this.halted) return;
		this.halted = true;
		if (this.recorder.state !== 'paused') this.recordedMs += Date.now() - this.since;
		if (this.recorder.state !== 'inactive') this.recorder.stop();
	}

	/** Hands the file over; `keep` is what is still on the device afterwards. */
	async finish(): Promise<{ file: FinishedFile; keep: RecordingKeeper }> {
		await this.stopped;
		this.dispose();
		await this.pieces;
		if (!this.taken) {
			await this.drop();
			throw new NothingRecorded('The recorder gave nothing.');
		}
		const keep = this.keeper!, { spot, recordedMs } = this;
		const whole = await this.desktop?.end(true, spot && { at: spot.at, bytes: spot.bytes(recordedMs) }) ?? false;
		const path = whole ? this.desktop!.path : null;
		if (path) await keep.saved(path);
		const blob = await keep.blob();
		return { file: { id: keep.note.id, fileName: path?.split(/[\\/]/).at(-1) ?? this.fileName, blob: spot ? withLength(blob, spot, recordedMs) : blob, path, saved: path !== null }, keep };
	}

	async discard(): Promise<void> {
		this.halt();
		await this.stopped;
		this.dispose();
		await this.pieces;
		await this.drop();
	}

	private async drop(): Promise<void> {
		await Promise.all([this.keeper!.drop(), this.desktop?.end(false)]);
	}

	private dispose(): void {
		this.composer?.dispose();
		void this.mixer.dispose();
	}
}
