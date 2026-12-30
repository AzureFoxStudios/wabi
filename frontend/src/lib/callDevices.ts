/**
 * The microphone and the speaker of a call: what there is, which ones are in use, and another one while the call goes on.
 * The microphone is the one of the settings: one choice, wherever it is made.
 */
import { get, writable, type Readable } from 'svelte/store';
import { getActiveAudioCaptureSession, microphoneSettled, onMicrophoneGone } from './audioCapture';
import { applyCurrentAudioProcessingToLocalTrack } from './calling';
import { callSpeaker, callSpeakersChanged, pickCallSpeaker } from './callSpeaker';
import { _ } from './i18n';
import { getPreferredMicDeviceId, setPreferredMicDeviceId } from './mediaRuntime';
import { toast } from './toast';

export interface MediaDeviceGroups {
	audioin: MediaDeviceInfo[];
	audioout: MediaDeviceInfo[];
	video: MediaDeviceInfo[];
}

export interface CallDevices {
	/** Null until somebody looked. */
	all: MediaDeviceGroups | null;
	/** Ids as they stand in `all`; "default" is the browser's row for whatever the system uses. In Firefox a speaker without an id is that row. */
	microphone: string;
	speaker: string;
}

async function list(): Promise<MediaDeviceGroups> {
	const found = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) ?? [];
	const of = (kind: MediaDeviceKind) => found.filter((device) => device.kind === kind);
	return { audioin: of('audioinput'), audioout: of('audiooutput'), video: of('videoinput') };
}

/** The microphone people are heard through now. The name is the one the system gives it. */
function microphoneInUse(): { id: string; name: string } | null {
	const track = getActiveAudioCaptureSession()?.sourceStream.getAudioTracks()[0];
	return track?.readyState === 'live' ? { id: track.getSettings().deviceId ?? '', name: track.label || get(_)('audio_settings.microphone') } : null;
}

const inUse = () => ({ microphone: microphoneInUse()?.id || getPreferredMicDeviceId() || 'default', speaker: callSpeaker() || 'default' });
const devices = writable<CallDevices>({ all: null, ...inUse() });
export const callDevices: Readable<CallDevices> = { subscribe: devices.subscribe };

export async function lookForCallDevices(): Promise<void> {
	const all = await list();
	devices.set({ all, ...inUse() });
}

/** The microphone in use was unplugged, and no other one was there. */
let nobodyHearsMe = false;
let picks = 0;
/** The microphone that was the choice before somebody began to try others. */
let choiceBefore: string | null | undefined;
/** Another microphone or speaker, at once. When it does not start the call goes on with the one before, and that is said. */
export async function pickCallDevice(kind: 'audioinput' | 'audiooutput', id: string): Promise<void> {
	if (kind === 'audiooutput') {
		if (!await pickCallSpeaker(id)) toast(get(_)('call.speaker_not_started'), { tone: 'warning' });
	} else {
		const mine = ++picks, any = id === 'default', before = getActiveAudioCaptureSession();
		if (choiceBefore === undefined) choiceBefore = getPreferredMicDeviceId();
		setPreferredMicDeviceId(any ? null : id);
		await applyCurrentAudioProcessingToLocalTrack();
		await microphoneSettled(); // a change of the settings may have begun again with it
		if (mine !== picks) return; // another one was picked meanwhile, and that one decides
		const now = microphoneInUse();
		nobodyHearsMe = !now && !!getActiveAudioCaptureSession();
		if (nobodyHearsMe) toast(get(_)('call.mic_gone'), { tone: 'error', timeout: 10_000 });
		// Firefox and Safari have no device called "default": whichever they take is right.
		if (now && (any ? getActiveAudioCaptureSession() === before : now.id && now.id !== id)) {
			setPreferredMicDeviceId(choiceBefore);
			toast(get(_)('call.mic_not_started', { values: { name: now.name } }), { tone: 'warning' });
		}
		choiceBefore = undefined;
	}
	devices.update((before) => ({ ...before, ...inUse() }));
}

async function anotherMicrophone(): Promise<void> {
	await applyCurrentAudioProcessingToLocalTrack();
	if (!getActiveAudioCaptureSession()) { nobodyHearsMe = false; return; } // the call is over
	const now = microphoneInUse();
	if (now) toast(get(_)(nobodyHearsMe ? 'call.mic_back' : 'call.mic_gone_other', { values: { name: now.name } }));
	else if (!nobodyHearsMe) toast(get(_)('call.mic_gone'), { tone: 'error', timeout: 10_000 });
	nobodyHearsMe = !now;
	devices.update((before) => ({ ...before, ...inUse() }));
}
onMicrophoneGone(() => {
	nobodyHearsMe = false; // until now they were heard
	void anotherMicrophone();
});

/** Something was plugged in or out. */
async function changed(): Promise<void> {
	const all = await list();
	callSpeakersChanged(all.audioout.map((one) => one.deviceId));
	if (nobodyHearsMe && all.audioin.length && !microphoneInUse()) await anotherMicrophone();
	devices.update((before) => ({ all: before.all && all, ...inUse() }));
}
if (typeof navigator !== 'undefined') navigator.mediaDevices?.addEventListener?.('devicechange', () => void changed());
