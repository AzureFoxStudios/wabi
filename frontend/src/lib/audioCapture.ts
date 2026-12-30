/**
 * audioCapture.ts
 * Audio capture, DSP pipeline setup, and camera stream management
 */

import { get } from 'svelte/store';
import { audioProcessingRuntimeStatus } from './callingStateStores';
import {
	CAMERA_CONSTRAINTS,
	type EffectiveAudioProcessingMode,
	type LocalAudioCaptureSession,
	type DspAudioPipeline
} from './callingTypes';
import { buildRTCConfig } from './turnConfig';
import { AudioCaptureOwner } from './audioCaptureOwner';
import { NoMediaHereError } from './noMediaHere';
import {
	getAudioCaptureConstraints,
	getStoredAudioProcessingMode,
	getPreferredMicDeviceId,
	setPreferredMicDeviceId,
	getPreferredCameraDeviceId,
	setPreferredCameraDeviceId,
	type AudioProcessingMode
} from './mediaRuntime';

const captureOwner = new AudioCaptureOwner(createAudioCaptureSession, disposeAudioCaptureSession);
let speakingAudioContext: AudioContext | null = null;

export function getRTCConfig(): RTCConfiguration {
	return buildRTCConfig();
}

export function supportsNoiseSuppressionConstraint(): boolean {
	if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getSupportedConstraints) return false;
	const supported = navigator.mediaDevices.getSupportedConstraints();
	return supported.noiseSuppression === true;
}

export function resolveEffectiveAudioProcessingMode(
	requested: AudioProcessingMode = getStoredAudioProcessingMode()
): EffectiveAudioProcessingMode {
	audioProcessingRuntimeStatus.update(state => ({
		...state,
		selected: requested
	}));

	if (typeof window === 'undefined') {
		return 'dsp';
	}

	const runtimeAudioModeOverride = (globalThis as any).__runtimeAudioModeOverride;
	if (runtimeAudioModeOverride) {
		audioProcessingRuntimeStatus.update(state => ({
			...state,
			effective: runtimeAudioModeOverride as EffectiveAudioProcessingMode,
			fallbackActive: true,
			reason: 'performance_guard'
		}));
		return runtimeAudioModeOverride;
	}

	if (requested === 'auto') {
		const effective = supportsNoiseSuppressionConstraint() ? 'rnn' : 'dsp';
		audioProcessingRuntimeStatus.update(state => ({
			...state,
			effective,
			fallbackActive: false,
			reason: effective === 'dsp' ? 'native_not_supported' : null
		}));
		return effective;
	}
	if (requested === 'rnn' && !supportsNoiseSuppressionConstraint()) {
		audioProcessingRuntimeStatus.update(state => ({
			...state,
			effective: 'dsp',
			fallbackActive: true,
			reason: 'native_not_supported'
		}));
		return 'dsp';
	}
	audioProcessingRuntimeStatus.update(state => ({
		...state,
		effective: requested,
		fallbackActive: false,
		reason: null
	}));
	return requested;
}

function createDspAudioPipeline(sourceStream: MediaStream): DspAudioPipeline {
	const context = new AudioContext({ sampleRate: 48000 });
	try {
		const sourceNode = context.createMediaStreamSource(sourceStream);
		const highPass = context.createBiquadFilter();
		highPass.type = 'highpass';
		highPass.frequency.value = 90;
		highPass.Q.value = 0.8;

		const notch = context.createBiquadFilter();
		notch.type = 'notch';
		notch.frequency.value = 60;
		notch.Q.value = 10;

		const lowPass = context.createBiquadFilter();
		lowPass.type = 'lowpass';
		lowPass.frequency.value = 11000;
		lowPass.Q.value = 0.7;

		const compressor = context.createDynamicsCompressor();
		compressor.threshold.value = -24;
		compressor.knee.value = 20;
		compressor.ratio.value = 3;
		compressor.attack.value = 0.003;
		compressor.release.value = 0.18;

		const destination = context.createMediaStreamDestination();
		sourceNode.connect(highPass);
		highPass.connect(notch);
		notch.connect(lowPass);
		lowPass.connect(compressor);
		compressor.connect(destination);

		const outputTrack = destination.stream.getAudioTracks()[0];
		if (!outputTrack) {
			throw new Error('DSP pipeline did not produce an audio track');
		}

		const pipeline: DspAudioPipeline = {
			context,
			sourceNode,
			highPass,
			lowPass,
			notch,
			compressor,
			destination,
			outputTrack
		};
		// This context is separate from the playback graph. Resuming only the
		// latter leaves a DSP microphone silently suspended after autoplay blocks.
		const resume = () => { if (context.state === 'suspended') void context.resume().catch(() => undefined); };
		resume();
		if (typeof document !== 'undefined') {
			document.addEventListener('pointerdown', resume, { passive: true });
			document.addEventListener('keydown', resume);
			dspResumeCleanup.set(pipeline, () => {
				document.removeEventListener('pointerdown', resume);
				document.removeEventListener('keydown', resume);
			});
		}
		return pipeline;
	} catch (error) {
		void context.close().catch(() => undefined);
		throw error;
	}
}

const dspResumeCleanup = new WeakMap<DspAudioPipeline, () => void>();

function disposeDspAudioPipeline(pipeline: DspAudioPipeline): void {
	dspResumeCleanup.get(pipeline)?.();
	dspResumeCleanup.delete(pipeline);
	try {
		pipeline.sourceNode.disconnect();
		pipeline.highPass.disconnect();
		pipeline.notch.disconnect();
		pipeline.lowPass.disconnect();
		pipeline.compressor.disconnect();
	} catch {
		// no-op
	}
	try {
		pipeline.outputTrack.stop();
	} catch {
		// no-op
	}
	void pipeline.context.close().catch(() => undefined);
}

export function disposeAudioCaptureSession(session: LocalAudioCaptureSession): void {
	if (session.pipeline) {
		disposeDspAudioPipeline(session.pipeline);
	} else {
		try {
			session.outputTrack.stop();
		} catch {
			// no-op
		}
	}
	try {
		session.sourceStream.getTracks().forEach(track => track.stop());
	} catch {
		// no-op
	}
}

export function clearActiveAudioCaptureSession(): void {
	captureOwner.clear();
}

export function prepareActiveAudioCaptureSession(
	commit: (session: LocalAudioCaptureSession) => void,
	replace = false
): Promise<LocalAudioCaptureSession> {
	return replace ? captureOwner.replace(commit) : captureOwner.ensure(commit);
}

/** Once no microphone is being opened any more. */
export const microphoneSettled = (): Promise<void> => captureOwner.settled();

let microphoneGone: (() => void) | null = null;
/** `run` when the microphone in use ends by itself: unplugged, or its battery is empty. */
export function onMicrophoneGone(run: () => void): void {
	microphoneGone = run;
}

export async function createAudioCaptureSession(): Promise<LocalAudioCaptureSession> {
	const mode = resolveEffectiveAudioProcessingMode();
	const sourceStream = await requestAudioSourceStream(mode);
	// `stop()` does not come here, only the device itself.
	sourceStream.getAudioTracks()[0]?.addEventListener('ended', () => { if (captureOwner.current?.sourceStream === sourceStream) microphoneGone?.(); });

	if (mode === 'dsp') {
		try {
			const pipeline = createDspAudioPipeline(sourceStream);
			return { sourceStream, outputTrack: pipeline.outputTrack, mode, pipeline };
		} catch (error) {
			sourceStream.getTracks().forEach(track => track.stop());
			throw error;
		}
	}

	const outputTrack = sourceStream.getAudioTracks()[0];
	if (!outputTrack) {
		sourceStream.getTracks().forEach(track => track.stop());
		throw new Error('Microphone stream has no audio track');
	}

	return {
		sourceStream,
		outputTrack,
		mode
	};
}

const nameOf = (error: unknown): string => (error as Error | undefined)?.name ?? '';
/** The device that was asked for is not plugged in. Not every browser calls this one a DOMException. */
const notThere = (error: unknown): boolean => ['NotFoundError', 'OverconstrainedError'].includes(nameOf(error));
const isRecoverableMediaDeviceError = (error: unknown): boolean => notThere(error) || ['NotReadableError', 'AbortError'].includes(nameOf(error));

/** Without https there is no `mediaDevices` at all, and asking for a microphone would only crash. */
export function assertMediaDevicesAvailable(): void {
	if (!globalThis.navigator?.mediaDevices?.getUserMedia) throw new NoMediaHereError();
}

async function requestAudioSourceStream(mode: EffectiveAudioProcessingMode): Promise<MediaStream> {
	assertMediaDevicesAvailable();
	const baseAudioConstraints: MediaTrackConstraints = getAudioCaptureConstraints(mode as AudioProcessingMode);
	const preferredMicId = getPreferredMicDeviceId();
	const attempts: Array<{
		label: string;
		audio: MediaTrackConstraints | true;
		clearPreferredDevice?: boolean;
	}> = [];

	if (preferredMicId) {
		attempts.push({
			label: 'preferred microphone',
			// Without `exact` it is a wish, and a browser may pass over it. Chromium does.
			audio: {
				...baseAudioConstraints,
				deviceId: { exact: preferredMicId }
			},
			clearPreferredDevice: true
		});
		// Picked in the middle of a call, and it does not start: then rather the one people are heard through now than any other.
		const inUse = captureOwner.current?.sourceStream.getAudioTracks()[0];
		const inUseId = inUse?.readyState === 'live' ? inUse.getSettings().deviceId : undefined;
		if (inUseId && inUseId !== preferredMicId) {
			attempts.push({ label: 'microphone in use', audio: { ...baseAudioConstraints, deviceId: { exact: inUseId } } });
		}
	}

	attempts.push(
		{
			label: 'default microphone',
			audio: { ...baseAudioConstraints }
		},
		{
			label: 'basic microphone',
			audio: true
		}
	);

	let lastError: unknown = null;
	for (const attempt of attempts) {
		try {
			return await navigator.mediaDevices.getUserMedia({
				audio: attempt.audio,
				video: false
			});
		} catch (error) {
			lastError = error;
			if (!isRecoverableMediaDeviceError(error)) {
				throw error;
			}
			if (attempt.clearPreferredDevice && !notThere(error)) { // one that is only unplugged stays the choice
				console.warn('[WebRTC] Preferred microphone failed, clearing saved mic device preference:', error);
				if (getPreferredMicDeviceId() === preferredMicId) setPreferredMicDeviceId(null); // another one may be the choice by now
			} else {
				console.warn(`[WebRTC] Audio capture attempt failed (${attempt.label}), retrying with fallback.`, error);
			}
		}
	}

	throw lastError instanceof Error ? lastError : new Error('Unable to capture microphone audio');
}

/** The camera that somebody asked for in a call. */
export type CameraWish = { deviceId: { exact: string } } | { facingMode: { exact: 'user' | 'environment' } };

/** `wish`: the one asked for in this call. When it does not start it is rather the one from `before` than the usual one; its settings say which. */
export async function requestCameraStream(wish?: CameraWish, before?: string): Promise<MediaStream> {
	assertMediaDevicesAvailable();
	const preferredCameraId = getPreferredCameraDeviceId();
	const attempts: Array<{
		label: string;
		video: MediaTrackConstraints | true;
		clearPreferredDevice?: boolean;
	}> = [];

	if (wish) attempts.push({ label: 'camera of this call', video: { ...CAMERA_CONSTRAINTS, ...wish } });
	if (before) attempts.push({ label: 'camera in use until now', video: { ...CAMERA_CONSTRAINTS, deviceId: { exact: before } } });

	if (preferredCameraId) {
		attempts.push({
			label: 'preferred camera',
			video: {
				...CAMERA_CONSTRAINTS,
				deviceId: { exact: preferredCameraId }
			},
			clearPreferredDevice: true
		});
	}

	attempts.push(
		{
			label: 'default camera',
			video: { ...CAMERA_CONSTRAINTS }
		},
		{
			label: 'basic camera',
			video: true
		}
	);

	let lastError: unknown = null;
	for (const attempt of attempts) {
		try {
			return await navigator.mediaDevices.getUserMedia({
				video: attempt.video,
				audio: false
			});
		} catch (error) {
			lastError = error;
			if (!isRecoverableMediaDeviceError(error)) {
				throw Object.assign(error as Error, { device: 'camera' });
			}
			if (attempt.clearPreferredDevice && !notThere(error)) { // one that is only unplugged stays the choice
				console.warn('[WebRTC] Preferred camera failed, clearing saved camera preference:', error);
				setPreferredCameraDeviceId(null);
			} else {
				console.warn(`[WebRTC] Camera capture attempt failed (${attempt.label}), retrying with fallback.`, error);
			}
		}
	}

	throw lastError instanceof Error ? lastError : new Error('Unable to capture camera video');
}

export function ensureSpeakingAudioContext(): AudioContext | null {
	if (typeof window === 'undefined') return null;
	if (speakingAudioContext) return speakingAudioContext;
	try {
		speakingAudioContext = new (window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)();
		return speakingAudioContext;
	} catch (error) {
		console.warn('[WebRTC] Speaking detection unavailable:', error);
		return null;
	}
}

export function getActiveAudioCaptureSession(): LocalAudioCaptureSession | null {
	return captureOwner.current;
}
