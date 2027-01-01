import { refusedOnPhone } from '$lib/refusedOnPhone';

import { isWebKitGtk } from '$lib/mediaCapabilities';
import { OggRecorder, type SoundRecorder } from './oggRecorder';

const MAX_DURATION = 300;
const BITS_PER_SECOND = 32000;
const MIME_TYPES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg'];

export type RecordingState = 'idle' | 'recording' | 'stopped' | 'preview';

export interface RecorderEngine {
	state: RecordingState;
	duration: number;
	level: number;
	audioUrl: string | null;
	audioBlob: Blob | null;
	error: string | null;
	permissionDenied: boolean;
}

/** Records sound: the engine's own recorder, or ours where it has none that works. The Linux app's engine says yes to MP4
 *  and then delivers nothing; with newer media parts, as on Fedora, it records WebM. */
export function soundRecorder(stream: MediaStream, audioBitsPerSecond?: number): SoundRecorder {
	const types = typeof MediaRecorder === 'undefined' ? [] : MIME_TYPES.filter((type) => !isWebKitGtk() || type !== 'audio/mp4');
	const mimeType = types.find((type) => MediaRecorder.isTypeSupported(type));
	return mimeType ? new MediaRecorder(stream, { mimeType, audioBitsPerSecond }) : new OggRecorder(stream, audioBitsPerSecond ?? BITS_PER_SECOND);
}

/** What the name of a recording ends in. The server and everybody's player go by that and not by what is in the file. */
export const recordingEnding = (type: string): string => (type.includes('webm') ? 'weba' : type.includes('ogg') ? 'ogg' : 'm4a');

export function formatTime(seconds: number): string {
	const mins = Math.floor(seconds / 60);
	const secs = seconds % 60;
	return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export async function loadDevices(): Promise<MediaDeviceInfo[]> {
	try {
		const devices = await navigator.mediaDevices.enumerateDevices();
		return devices.filter((d) => d.kind === 'audioinput');
	} catch {
		return [];
	}
}

export function getDeviceLabel(device: MediaDeviceInfo, index: number, t: (key: string, opts?: { values: { index: number } }) => string): string {
	return device.label || t('audio.microphone_fallback', { values: { index: index + 1 } });
}

export interface StartRecordingOpts {
	deviceId: string;
	/** The microphone is on. Whoever closes the window from now on can turn it off, however long the recorder still needs. */
	onStream: (stream: MediaStream) => void;
	onStateChange: (state: RecordingState) => void;
	onDurationTick: (duration: number) => void;
	onLevelTick: (level: number) => void;
	onComplete: (blob: Blob, url: string) => void;
	onError: (error: string, permissionDenied: boolean) => void;
	t: (key: string) => string;
}

let timerInterval: number | null = null;
let levelInterval: number | null = null;
let audioContext: AudioContext | null = null;
let analyser: AnalyserNode | null = null;

function stopTimer() {
	if (timerInterval !== null) { clearInterval(timerInterval); timerInterval = null; }
}

function stopVisualization() {
	if (levelInterval !== null) { clearInterval(levelInterval); levelInterval = null; }
	if (audioContext) { void audioContext.close().catch(() => undefined); audioContext = null; }
	analyser = null;
}

export async function startRecording(opts: StartRecordingOpts): Promise<{ stream: MediaStream | null; recorder: SoundRecorder | null }> {
	let stream: MediaStream | null = null;
	let recorder: SoundRecorder | null = null;
	try {
		stream = await navigator.mediaDevices.getUserMedia({
			audio: {
				deviceId: opts.deviceId ? { exact: opts.deviceId } : undefined,
				echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1, sampleRate: 48000
			}
		});
		opts.onStream(stream);
		recorder = soundRecorder(stream, BITS_PER_SECOND);
		const chunks: Blob[] = [];
		recorder.ondataavailable = (ev) => { if (ev.data.size > 0) chunks.push(ev.data); };
		const source = stream;
		recorder.onstop = () => {
			// Recording is over: the clock stops and the microphone is let go, before the preview.
			stopTimer();
			stopVisualization();
			source.getTracks().forEach((track) => track.stop());
			if (chunks.length === 0) { opts.onError(opts.t('audio.errors.no_audio'), false); return; }
			const blob = new Blob(chunks, { type: recorder?.mimeType || 'audio/webm' });
			if (blob.size > 10 * 1024 * 1024) { opts.onError(opts.t('audio.errors.too_large'), false); return; }
			const url = URL.createObjectURL(blob);
			opts.onComplete(blob, url);
		};
		await recorder.start(100);
		opts.onStateChange('recording');
		let duration = 0;
		timerInterval = window.setInterval(() => {
			duration++;
			opts.onDurationTick(duration);
			if (duration >= MAX_DURATION) { if (recorder && recorder.state === 'recording') recorder.stop(); }
		}, 1000);
		// Visualization
		try {
			audioContext = new AudioContext();
			analyser = audioContext.createAnalyser();
			const input = audioContext.createMediaStreamSource(stream);
			analyser.fftSize = 512;
			input.connect(analyser);
			const samples = new Uint8Array(analyser.fftSize);
			levelInterval = window.setInterval(() => {
				if (!analyser) return;
				analyser.getByteTimeDomainData(samples);
				opts.onLevelTick(computeLevel(samples));
			}, 50);
		} catch { /* visualization optional */ }
	} catch (err) {
		stream?.getTracks().forEach((track) => track.stop());
		let error = opts.t('audio.errors.start_failed');
		let permissionDenied = false;
		if (err instanceof Error) {
			if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') { error = refusedOnPhone('microphone') ?? opts.t('audio.errors.access_required'); permissionDenied = true; }
			else if (err.name === 'NotFoundError') error = opts.t('audio.errors.not_found');
		}
		opts.onError(error, permissionDenied);
	}
	return { stream, recorder };
}

export function stopRecording(recorder: SoundRecorder | null, state: RecordingState): void {
	if (recorder && state === 'recording') recorder.stop();
}

export function stopAll(stream: MediaStream | null, recorder: SoundRecorder | null, audioUrl: string | null): void {
	stopTimer();
	stopVisualization();
	if (stream) { stream.getTracks().forEach((track) => track.stop()); }
	if (recorder) {
		// Thrown away, not finished: `stop` reports its sound later, and that must reach nobody.
		recorder.ondataavailable = null;
		recorder.onstop = null;
		if (recorder.state !== 'inactive') recorder.stop();
	}
	if (audioUrl) URL.revokeObjectURL(audioUrl);
}

/** How loud these samples are, 0–1. Unsigned time-domain bytes rest at 128, so silence is 0. */
export function computeLevel(samples: Uint8Array): number {
	let sum = 0;
	for (const sample of samples) sum += ((sample - 128) / 128) ** 2;
	return samples.length ? Math.min(1, Math.sqrt(sum / samples.length) * 4) : 0;
}
