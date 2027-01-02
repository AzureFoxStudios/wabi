/**
 * Call recording, as the rest of the app sees it. When it runs, pauses and ends is decided in
 * callRecorder.ts; what goes into the files in callRecordingSession.ts and callRecordingFile.ts; where
 * the pieces live meanwhile in callRecordingKeep.ts. A recording stays on this device. Sending one to
 * the recordings room is a press of its own (loreRecording.ts).
 */
import { derived, get, writable, type Readable } from 'svelte/store';
import { _ } from './i18n';
import { confirmAction } from './confirm';
import { toast } from './toast';
import { getSocket, connected } from './socketConnection';
import { currentUser } from './presenceIdentity';
import { recordsHere } from './callRecordingPresence';
import { isGuestAccount } from './guestAccount';
import { getServerUrl } from './serverUrl';
import { isMobileTauri } from './tauri-platform';
import { nativeVoiceEnabled } from './nativeVoice';
import { createCallRecorder, NotInCall, RecordingCancelled, type RecordedCall, type RecorderEnd } from './callRecorder';
import { CallRecordingSession, type SavedRecording } from './callRecordingSession';
import { NoRoom, NothingRecorded } from './callRecordingFile';
import { getCurrentSnapshot, recordedCall, recordedCallName, recordingSources, sessionIdsOf } from './callRecordingSnapshot';
import { copyMayGo, getDefaultMode, getDefaultPreset, noRecorderHere, triggerBrowserDownload } from './callRecordingUtils';
import { unlockAudioContext } from './callRecordingAudio';
import { lengthSpotIn, withLength } from './webmLength';
import { dropKept, keptBlob, leftRecordings, markSaved, type KeptRecording } from './callRecordingKeep';
import { INITIAL_STATE, type CallRecordingMode, type CallRecordingProblem, type CallRecordingStartOptions, type CallRecordingState, type FinishedRecording } from './callRecordingTypes';

export type { CallRecordingMode, CallRecordingPreset, CallRecordingStatus, CallRecordingState, FinishedRecording } from './callRecordingTypes';

export const callRecordingState = writable<CallRecordingState>({ ...INITIAL_STATE });
/** Recordings that are over and still to be looked after, the newest first. */
const allFinished = writable<FinishedRecording[]>([]);

const SIGN_ANSWER_MS = 10_000;
const words = () => get(_);

/** The server did not say that everybody in the call sees the sign. */
class NoSign extends Error {}
/** It takes the sign down when the line drops, and doesn't tell whoever comes in later. */
class OldServer extends Error {}

/** Everybody in the call sees who records. Counts only when the server has said so. */
function sign(on: RecordedCall | null, recordingId: string): Promise<string[] | void> {
	recordsHere(on ? sessionIdsOf(on) : [], recordingId); // a locked call says it by itself too, also when the server hears nothing
	return new Promise((resolve, reject) => {
		const socket = getSocket();
		// Without a connection it would wait in line and go out at some later time.
		if (!socket?.connected) return reject(new NoSign('no connection'));
		const timer = setTimeout(() => reject(new NoSign('no answer')), SIGN_ANSWER_MS);
		socket.emit('call-recording-set-active', on ? { active: true, scope: on.scope, channelId: on.channelId, peerId: on.scope === 'direct' ? on.key.replace(/^direct:/, '') : undefined, recordingId } : { active: false, recordingId }, (answer?: { ok?: boolean; error?: string; signLastsMs?: number; rooms?: string[] }) => {
			clearTimeout(timer);
			if (answer?.ok && on && !answer.signLastsMs) reject(new OldServer('an older server'));
			else if (answer?.ok) resolve(on?.scope === 'channel' ? answer.rooms : undefined); else reject(answer?.error === 'not in this call' ? new NotInCall(answer.error) : new NoSign(answer?.error ?? 'refused'));
		});
	});
}

/** Server and account: nobody else on this device is offered the recording. */
function owner(): string | null {
	const me = get(currentUser);
	return me ? `${getServerUrl()} ${me.dbUserId || me.id}` : null;
}

/** Those of the person who is signed in now. */
export const finishedRecordings: Readable<FinishedRecording[]> = derived([allFinished, currentUser], ([all]) => all.filter((one) => one.owner === owner()));

const recorder = createCallRecorder<CallRecordingStartOptions, SavedRecording>({
	call: recordedCall,
	connected: () => getSocket()?.connected === true,
	sign,
	now: () => Date.now(),
	newId: () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
	async open(options, call) {
		const t = words(), mode = options.mode ?? getDefaultMode(getCurrentSnapshot());
		const session = new CallRecordingSession({
			call,
			mode,
			preset: options.preset ?? getDefaultPreset(mode),
			stemMode: options.stemMode,
			respectLocalMute: options.respectLocalMute ?? null,
			owner: recordedBy = owner() ?? '',
			words: {
				what: recordedCallName(call, {
					with: (name) => t('recording.file_with', { values: { name } }),
					in: (name) => t('recording.file_in', { values: { name } }),
					plain: t('recording.file_plain')
				}),
				mic: t('recording.file_mic'),
				others: t('recording.file_others'),
				myScreen: t('recording.file_my_screen'),
				screenOf: (name) => t('recording.file_screen_of', { values: { name } })
			},
			broken: (error) => {
				console.warn('[CallRecording] the browser stopped recording:', error);
				void stopAndKeep(error instanceof NoRoom ? 'no-room' : 'broke-off').catch(() => undefined);
			}
		});
		running = session;
		callRecordingState.update((state) => ({ ...state, mode, startedAt: Date.now() }));
		return session;
	}
}, {
	phase(phase) {
		callRecordingState.update((state) => ({
			...state,
			status: phase === 'recording' || phase === 'paused' ? 'recording' : phase === 'saving' ? 'saving' : 'idle',
			starting: phase === 'starting',
			paused: phase === 'paused',
			problem: phase === 'starting' ? null : state.problem,
			elapsedMs: phase === 'starting' ? 0 : recorder.elapsedMs() || state.elapsedMs
		}));
		if (phase === 'paused') toast(words()('recording.paused_note'), { tone: 'warning' });
		if (phase === 'idle' || phase === 'saving') { running = null; stopWatching(); }
	},
	ended: (why, saved) => void keep(saved, whyItEnded(why)).catch((error) => failed(error))
});

let running: CallRecordingSession | null = null;
let recordedBy = '';

const whyItEnded = (why: RecorderEnd): CallRecordingProblem => why;

// ---------- while it runs ----------

let watching: Array<() => void> = [];

function watch(): void {
	stopWatching();
	let due = false;
	// After the change is through: a call that is put in the place of another is never looked at half way.
	const soon = () => { if (!due) { due = true; setTimeout(() => { due = false; look(); }, 0); } };
	watching = [connected, currentUser, ...recordingSources].map((store) => (store.subscribe as (run: () => void) => () => void)(soon));
	const clock = setInterval(() => {
		look();
		running?.refresh();
		if (get(callRecordingState).status === 'recording') callRecordingState.update((state) => ({ ...state, elapsedMs: recorder.elapsedMs() }));
	}, 1000);
	window.addEventListener('pagehide', leavePage);
	watching.push(() => clearInterval(clock), () => window.removeEventListener('pagehide', leavePage));
}

function look(): void {
	// Another account on this page: what the first one recorded ends here, and stays theirs.
	const me = owner();
	if (running && me && me !== recordedBy) void stopAndKeep(null).catch(() => undefined);
	else recorder.look();
}

function stopWatching(): void {
	watching.splice(0).forEach((stop) => stop());
}

/** Set while the page is closing: a download started now would be lost, and the next page offers the recording. */
let pageGone: Promise<void> | null = null;

function leavePage(): void {
	pageGone = new Promise((resolve) => window.addEventListener('pageshow', () => { pageGone = null; resolve(); }, { once: true }));
	void stopAndKeep(null).catch(() => undefined);
}

// ---------- start and stop ----------

export async function startCallRecording(options: CallRecordingStartOptions = {}): Promise<void> {
	// While the press still counts: later the browser would keep the sound asleep.
	unlockAudioContext();
	if (recorder.busy()) throw new Error('A call recording is already active.');
	letGoOfSaved();
	watch();
	try {
		await recorder.start(options);
	} catch (error) {
		if (!recorder.busy()) stopWatching();
		if (!(error instanceof RecordingCancelled)) {
			callRecordingState.set({ ...INITIAL_STATE, problem: error instanceof OldServer ? 'old-server' : error instanceof NoSign || error instanceof NotInCall ? 'no-sign' : 'failed' });
			throw error;
		}
	}
}

export const stopCallRecording = (): Promise<void> => stopAndKeep(null);

function stopAndKeep(problem: CallRecordingProblem | null): Promise<void> {
	return keep(recorder.stop(), problem).catch((error) => { failed(error); throw error; });
}

function failed(error: unknown): void {
	console.warn('[CallRecording] the recording could not be finished:', error);
	const empty = error instanceof NothingRecorded;
	callRecordingState.set({ ...INITIAL_STATE, problem: empty ? 'empty' : 'failed' });
	// Said here: a call that ended took its button with it.
	if (empty) toast(words()('recording.problem_empty'), { tone: 'error' });
}

/** Hands the files over as soon as they are whole, and puts up the card that says where they are. */
async function keep(saving: Promise<SavedRecording | null>, ended: CallRecordingProblem | null): Promise<void> {
	const by = recordedBy;
	const saved = await saving;
	if (!saved) return;
	const problem = saved.onlyVoices ? 'only-voices' : ended;
	if (pageGone) await pageGone;
	const files = saved.files.map((file) => ({ ...file }));
	// The Android app's page can't download. There the card has the button.
	if (!isMobileTauri()) for (const file of files.filter((one) => !one.saved)) {
		triggerBrowserDownload(file.blob, file.fileName);
		file.saved = true;
	}
	saved.keepers.forEach((keeper) => keeper.close());
	for (const file of files) if (file.saved) handedOver(file.id, !file.path);
	callRecordingState.set({ ...INITIAL_STATE, problem });
	allFinished.update((all) => [{ owner: by, files, leftBehind: false, startedAt: saved.startedAt, problem }, ...all]);
}

/** A download the browser has only begun is lost when the page closes now: until it is surely through, the next page offers the recording. */
const DOWNLOAD_MS = 60_000;

const downloading = new Set<string>();

function handedOver(id: string, asDownload: boolean): void {
	if (!asDownload) return void markSaved(id).catch(() => undefined);
	downloading.add(id);
	setTimeout(() => {
		downloading.delete(id);
		const shown = get(allFinished).some((one) => one.files.some((file) => file.id === id));
		void (shown ? markSaved(id) : dropKept(id)).catch(() => undefined);
	}, DOWNLOAD_MS);
}

/** Saved ones are only here for "save again" and for the recordings room. */
function letGoOfSaved(): void {
	for (const one of get(finishedRecordings)) if (copyMayGo(one)) void forgetRecording(one);
}

/** Takes it off the card and out of the browser's storage. A file that was saved stays where it is. */
export async function forgetRecording(recording: FinishedRecording): Promise<void> {
	allFinished.update((all) => all.filter((one) => one !== recording));
	for (const file of recording.files) if (!downloading.has(file.id)) await dropKept(file.id).catch(() => undefined);
}

/** The browser downloads the files now. */
export function recordingHandedOver(recording: FinishedRecording): void {
	for (const file of recording.files) handedOver(file.id, true);
	allFinished.update((all) => all.map((one) => (one === recording ? { ...one, files: one.files.map((file) => ({ ...file, saved: true })) } : one)));
}

let askedFor: string | null = null;

/** Its length is known now: from the start to the last piece. */
async function cutOff(note: KeptRecording): Promise<Blob> {
	const blob = await keptBlob(note), spot = await lengthSpotIn(blob);
	return spot ? withLength(blob, spot, note.lastAt - note.startedAt) : blob;
}

/** Once after signing in: recordings of this person that a closed or crashed page could not save any more. */
export async function findLeftRecordings(): Promise<void> {
	const me = owner();
	if (!me || askedFor === me) return;
	askedFor = me;
	allFinished.update((all) => all.filter((one) => !one.leftBehind));
	try {
		const found = await Promise.all((await leftRecordings(me)).map(async (note): Promise<FinishedRecording> => ({
			owner: me,
			files: [{ id: note.id, fileName: note.fileName, blob: await cutOff(note), path: note.path ?? null, saved: Boolean(note.path) }],
			leftBehind: true, startedAt: note.startedAt, problem: null
		})));
		if (askedFor === me) allFinished.update((all) => [...all, ...found]);
	} catch (error) {
		console.warn('[CallRecording] left recordings could not be read:', error);
	}
}

// ---------- the button ----------

export interface RecordingAbility {
	/** The words why this device or this person can't record, said before anybody tries. */
	why: string | null;
	/** Sound works, pictures don't. */
	whyNoPictures: string | null;
}

const nativeVoice = writable(false);
if (typeof window !== 'undefined') void nativeVoiceEnabled().then((on) => nativeVoice.set(on));

export const callRecordingAbility: Readable<RecordingAbility> = derived([_, currentUser, connected, nativeVoice], ([t, me, online, native]) => {
	const noRecorder = noRecorderHere();
	const why = noRecorder ? t(noRecorder) : native ? t('recording.cant_native') : isGuestAccount(me) ? t('recording.cant_guest') : !online ? t('recording.cant_offline') : null;
	const pictures = typeof HTMLCanvasElement !== 'undefined' && typeof HTMLCanvasElement.prototype.captureStream === 'function';
	return { why, whyNoPictures: pictures ? null : t('recording.cant_pictures') };
});

/** Record or Stop, from any button. What goes wrong is said here, so no button has to. */
export async function pressRecord(mode?: CallRecordingMode): Promise<void> {
	const t = words(), stopping = recorder.busy();
	try {
		if (stopping) return await stopCallRecording();
		const { why, whyNoPictures } = get(callRecordingAbility);
		if (why) return void toast(why, { tone: 'warning' });
		if (whyNoPictures) mode = 'audio';
		await startCallRecording({ mode });
	} catch (error) {
		console.warn('[CallRecording]', error);
		if (stopping) { if (!(error instanceof NothingRecorded)) toast(t('recording.problem_failed'), { tone: 'error' }); }
		else if (get(callRecordingState).problem === 'old-server') toast(t('recording.problem_old_server'), { tone: 'error' });
		else toast(t(get(callRecordingState).problem === 'no-sign' ? 'recording.problem_no_sign' : 'recording.problem_start'), { tone: 'error', action: t('common.retry'), onAction: () => void pressRecord(mode) });
	}
}

export function refreshCallRecordingMix(): void {
	running?.refresh();
}

/** mm:ss / h:mm:ss for REC banners (the call header and the VoiceView footer). */
export function formatRecordingElapsedForUi(elapsedMs: number): string {
	const totalSeconds = Math.max(0, Math.floor((elapsedMs || 0) / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) {
		return `${hours}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
	}
	return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}

/** Before every "leave call": true when nothing is recorded, or when the person agrees that it ends and is saved. */
export async function confirmLeaveWhileRecording(): Promise<boolean> {
	if (!recorder.busy()) return true;
	const t = words();
	const okToLeave = await confirmAction({
		title: t('ask.leave_recording'), body: t('ask.leave_recording_body'), confirm: t('ask.leave_and_stop'), cancel: t('ask.stay'), danger: true
	});
	// It stops at once; the file is made while the person leaves.
	if (okToLeave) void stopCallRecording().catch(() => undefined);
	return okToLeave;
}
