/** A running recording: the file with everything in it and, if asked for, one per voice. */
import { getStoredCallRecordingStemMode, type CallRecordingStemMode } from './mediaRuntime';
import type { CallRecordingMode, CallRecordingPreset, CallRecordingSnapshot, FinishedFile, StemSpec } from './callRecordingTypes';
import { buildMicStemInputs, buildMixedAudioInputs, buildParticipantStemInputs, buildRelayStemInputs, buildShareStemInputs, recordingFileName } from './callRecordingUtils';
import { NothingRecorded, RecordingFile } from './callRecordingFile';
import type { RecordingKeeper } from './callRecordingKeep';
import type { RecordedCall, RecorderSession } from './callRecorder';
import { getCurrentSnapshot, recordedCall, recordingSources } from './callRecordingSnapshot';

const MAIN = 'mixed';

export interface SavedRecording {
	/** The recording first, then the single voices. */
	files: FinishedFile[];
	keepers: RecordingKeeper[];
	startedAt: number;
	/** The file with everybody in it stayed empty: these are single voices. */
	onlyVoices: boolean;
}

/** What the parts of a file name are called, in the language of the app. */
export interface RecordingWords { what: string; mic: string; others: string; myScreen: string; screenOf(name: string): string }

export interface RecordingSessionOptions {
	/** The call and the rooms whose people see the sign. */
	call: RecordedCall;
	mode: CallRecordingMode;
	preset: CallRecordingPreset;
	stemMode?: CallRecordingStemMode;
	respectLocalMute: boolean | null;
	owner: string;
	words: RecordingWords;
	broken(error: unknown): void;
}

export function stemSpecs(snapshot: CallRecordingSnapshot, stemMode: CallRecordingStemMode, words: RecordingWords): StemSpec[] {
	if (stemMode === 'mixed-only') return [];
	const specs: StemSpec[] = [];
	if (snapshot.localStream?.getAudioTracks().length) specs.push({ id: 'mic', name: words.mic, resolveInputs: buildMicStemInputs });
	if (stemMode !== 'mixed-plus-all-audio') return specs;
	for (const call of snapshot.activeCalls) {
		if (call.stream.getAudioTracks().length) specs.push({ id: `call-${call.userId}`, name: call.username || call.userId, resolveInputs: buildParticipantStemInputs(call.userId) });
	}
	// Over the server everybody else arrives as one sound, so they are one file.
	for (const id of snapshot.sessionIds) if (buildRelayStemInputs(id)(snapshot).length) specs.push({ id: `relay-${id}`, name: words.others, resolveInputs: buildRelayStemInputs(id) });
	if (snapshot.localScreenStream?.getAudioTracks().length) specs.push({ id: 'share-local', name: words.myScreen, resolveInputs: buildShareStemInputs('local', true) });
	for (const share of snapshot.screenShares) {
		if (share.stream.getAudioTracks().length) specs.push({ id: `share-${share.userId}`, name: words.screenOf(share.username || share.userId), resolveInputs: buildShareStemInputs(share.userId, false) });
	}
	return specs;
}

export class CallRecordingSession implements RecorderSession<SavedRecording> {
	private readonly files = new Map<string, RecordingFile>();
	private readonly startedAt = Date.now();
	private readonly stemMode: CallRecordingStemMode;
	private stopListening: () => void = () => {};
	private paused = false;
	private halted = false;
	private due = false;
	private call: RecordedCall;

	constructor(private readonly options: RecordingSessionOptions) {
		this.call = options.call;
		this.stemMode = options.stemMode ?? getStoredCallRecordingStemMode();
		const snapshot = this.look();
		if (!snapshot) throw new Error('The call is over.');
		this.add(MAIN, '', snapshot, buildMixedAudioInputs);
		this.addStems(snapshot);
		const listening = recordingSources.map((store) => (store.subscribe as (run: () => void) => () => void)(() => this.soon()));
		this.stopListening = () => listening.splice(0).forEach((stop) => stop());
	}

	private add(id: string, part: string, snapshot: CallRecordingSnapshot, resolveInputs: StemSpec['resolveInputs']): void {
		const { words, owner, preset, respectLocalMute, broken } = this.options, main = id === MAIN;
		const file = new RecordingFile({
			id, preset, owner, respectLocalMute, resolveInputs, snapshot, startedAt: this.startedAt,
			mode: main ? this.options.mode : 'audio',
			name: (extension) => recordingFileName(words.what, this.startedAt, extension, part),
			compressorEnabled: main,
			broken: main ? broken : (error) => { console.warn('[CallRecording] one voice stopped:', error); this.files.get(id)?.halt(); }
		});
		this.files.set(id, file);
		if (this.paused) file.pause();
	}

	private addStems(snapshot: CallRecordingSnapshot): void {
		for (const { id, name, resolveInputs } of stemSpecs(snapshot, this.stemMode, this.options.words)) {
			if (this.files.has(id)) continue;
			// The recording itself matters more than an extra file.
			try { this.add(id, name, snapshot, resolveInputs); } catch (error) { console.warn('[CallRecording] no extra file:', error); }
		}
	}

	/** Several stores change together; one look afterwards is enough. */
	private soon(): void {
		if (this.due) return;
		this.due = true;
		queueMicrotask(() => { this.due = false; this.refresh(); });
	}

	/** What may be taken in: the rooms that have been told, not one that was joined a moment ago. */
	private look(): CallRecordingSnapshot | null {
		const now = recordedCall();
		return now?.key === this.call.key ? getCurrentSnapshot({ ...now, rooms: now.rooms.filter((room) => this.call.rooms.includes(room)) }) : null;
	}

	told(call: RecordedCall): void { this.call = call; }

	refresh(): void {
		if (this.halted) return;
		const snapshot = this.look();
		// While the call is on its way back the last picture stays.
		if (!snapshot) return;
		this.addStems(snapshot);
		for (const file of this.files.values()) file.sync(snapshot);
	}

	pause(): void { this.paused = true; for (const file of this.files.values()) file.pause(); }
	resume(): void { this.paused = false; this.refresh(); for (const file of this.files.values()) file.resume(); }
	halt(): void {
		this.halted = true;
		this.stopListening();
		for (const file of this.files.values()) file.halt();
	}

	async finish(): Promise<SavedRecording> {
		const done = await Promise.allSettled([...this.files.values()].map((file) => file.finish()));
		const whole = done.flatMap((one) => (one.status === 'fulfilled' ? [one.value] : []));
		if (done[0].status === 'rejected') {
			if (!whole.length || !(done[0].reason instanceof NothingRecorded)) throw done[0].reason;
			console.warn('[CallRecording] only the extra files have something in them:', done[0].reason);
		}
		return { files: whole.map((one) => one.file), keepers: whole.map((one) => one.keep), startedAt: this.startedAt, onlyVoices: done[0].status === 'rejected' };
	}

	discard(): void {
		this.halt();
		for (const file of this.files.values()) void file.discard().catch(() => undefined);
	}
}
