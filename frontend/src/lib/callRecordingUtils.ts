/**
 * callRecordingUtils.ts
 * Utility functions for MIME types, file naming, defaults, and audio inputs
 */

import { isDesktopTauri, isTauriRuntime } from './tauri-platform';
import { callAudioRecordStream } from './callAudioGraph';
import type { CallRecordingMode, CallRecordingPreset, CallRecordingSnapshot, FinishedRecording, RecordingAudioInput } from './callRecordingTypes';
import { isWebKitGtk } from './mediaCapabilities';

export function extensionFromMimeType(mode: CallRecordingMode, mimeType: string): string {
	if (mimeType.includes('mp4')) return mode === 'audio' ? 'm4a' : 'mp4';
	return mimeType.includes('ogg') ? 'ogg' : 'webm';
}

const two = (value: number): string => value.toString().padStart(2, '0');

/** `2026-12-30 16.25`: sorts by itself, and every system takes it in a file name. */
export function dateForFileName(timestamp: number): string {
	const date = new Date(timestamp);
	return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}.${two(date.getMinutes())}`;
}

/** Characters some system refuses in a file name, and those that turn the text around. */
const NOT_IN_A_NAME = /[\u0000-\u001f<>:"/\\|?*\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g;

/** "Wabi call with Bob, 2026-12-30 16.25.mp4". `what` says which call; `part` names a single voice. */
export function recordingFileName(what: string, startedAt: number, extension: string, part = ''): string {
	const clean = (text: string, most: number) => [...text.replace(NOT_IN_A_NAME, ' ').replace(/\s+/g, ' ').trim()].slice(0, most).join('').trim();
	return `${clean(what, 60) || 'Wabi call'}, ${dateForFileName(startedAt)}${part ? `, ${clean(part, 40)}` : ''}.${extension}`;
}

export function getDefaultMode(snapshot: CallRecordingSnapshot): CallRecordingMode {
	if (snapshot.isSharing) return 'video';
	if (snapshot.localScreenStream?.getVideoTracks().length) return 'video';
	if (snapshot.localStream?.getVideoTracks().length && !snapshot.isVideoOff) return 'video';
	if (snapshot.activeCalls.some((call) => call.isVideoEnabled && call.stream.getVideoTracks().length > 0)) return 'video';
	if (snapshot.screenShares.some((share) => share.stream.getVideoTracks().length > 0)) return 'video';
	if (snapshot.remoteVideo.size > 0 || snapshot.localVideo.size > 0) return 'video';
	return 'audio';
}

export function getDefaultPreset(mode: CallRecordingMode): CallRecordingPreset {
	if (mode === 'audio') return 'podcast';
	return isDesktopTauri() ? 'creator' : 'class';
}

export function hashString(value: string): number {
	let hash = 0;
	for (let index = 0; index < value.length; index += 1) {
		hash = value.charCodeAt(index) + ((hash << 5) - hash);
	}
	return Math.abs(hash);
}

export function colorFromLabel(label: string): string {
	const colors = ['#2d5bff', '#0ea5a3', '#e17b2d', '#8b5cf6', '#dc2626', '#16a34a', '#ca8a04'];
	return colors[hashString(label) % colors.length];
}

/**
 * May the browser's copy go when the next recording begins? Of a recording that a crash cut off, the file
 * in the folder can lack the last pieces, so there the copy stays until the person closes the card.
 */
export function copyMayGo(recording: Pick<FinishedRecording, 'files' | 'leftBehind'>): boolean {
	return recording.files.every((file) => file.saved && !(recording.leftBehind && file.path));
}

export function triggerBrowserDownload(blob: Blob, fileName: string): void {
	const url = URL.createObjectURL(blob);
	const anchor = document.createElement('a');
	anchor.href = url;
	anchor.download = fileName;
	anchor.rel = 'noopener';
	document.body.appendChild(anchor);
	anchor.click();
	anchor.remove();
	window.setTimeout(() => {
		URL.revokeObjectURL(url);
	}, 60_000);
}

/** What comes over the server: one stream per call, everybody in it together. */
function relayInput(sessionId: string): RecordingAudioInput[] {
	const stream = callAudioRecordStream(sessionId);
	return stream ? [{ id: `relay:${sessionId}`, stream, gain: 1 }] : [];
}

/** Everybody else who comes over the server, in one file: their voices arrive here mixed. */
export function buildRelayStemInputs(sessionId: string) {
	return (snapshot: Pick<CallRecordingSnapshot, 'sessionIds'>) => (snapshot.sessionIds.includes(sessionId) ? relayInput(sessionId) : []);
}

export function buildMixedAudioInputs(snapshot: CallRecordingSnapshot, respectLocalMute: boolean): RecordingAudioInput[] {
	const inputs: RecordingAudioInput[] = [];

	if (snapshot.localStream?.getAudioTracks().length) {
		inputs.push({
			id: 'local-mic',
			stream: snapshot.localStream,
			gain: respectLocalMute && snapshot.isMuted ? 0 : 1
		});
	}

	for (const call of snapshot.activeCalls) {
		if (!call.stream.getAudioTracks().length) continue;
		inputs.push({
			id: `call:${call.userId}`,
			stream: call.stream,
			gain: 1
		});
	}

	if (snapshot.localScreenStream?.getAudioTracks().length) {
		inputs.push({
			id: 'share:local',
			stream: snapshot.localScreenStream,
			gain: 1
		});
	}

	for (const share of snapshot.screenShares) {
		if (!share.stream.getAudioTracks().length) continue;
		inputs.push({
			id: `share:${share.userId}`,
			stream: share.stream,
			gain: 1
		});
	}

	for (const id of snapshot.sessionIds) inputs.push(...relayInput(id));

	return inputs;
}

export function buildMicStemInputs(snapshot: CallRecordingSnapshot, respectLocalMute: boolean): RecordingAudioInput[] {
	if (!snapshot.localStream?.getAudioTracks().length) {
		return [];
	}
	return [
		{
			id: 'local-mic',
			stream: snapshot.localStream,
			gain: respectLocalMute && snapshot.isMuted ? 0 : 1
		}
	];
}

export function buildParticipantStemInputs(userId: string) {
	return (snapshot: CallRecordingSnapshot) => {
		const call = snapshot.activeCalls.find((entry) => entry.userId === userId);
		if (!call?.stream.getAudioTracks().length) {
			return [];
		}
		return [
			{
				id: `call:${call.userId}`,
				stream: call.stream,
				gain: 1
			}
		];
	};
}

export function buildShareStemInputs(shareId: string, isLocal: boolean) {
	return (snapshot: CallRecordingSnapshot) => {
		if (isLocal) {
			if (!snapshot.localScreenStream?.getAudioTracks().length) {
				return [];
			}
			return [
				{
					id: 'share:local',
					stream: snapshot.localScreenStream,
					gain: 1
				}
			];
		}

		const share = snapshot.screenShares.find((entry) => entry.userId === shareId);
		if (!share?.stream.getAudioTracks().length) {
			return [];
		}
		return [
			{
				id: `share:${share.userId}`,
				stream: share.stream,
				gain: 1
			}
		];
	};
}

/**
 * Why this browser or app can't record, as a key of the words. The engine of the Linux app has a
 * MediaRecorder, but it refuses every kind of file or writes an empty one.
 */
export function noRecorderHere(linuxEngine = isWebKitGtk(), app = isTauriRuntime()): string | null {
	if (linuxEngine) return app ? 'recording.cant_linux_app' : 'recording.cant_browser';
	return typeof MediaRecorder !== 'undefined' && typeof AudioContext !== 'undefined' ? null : 'recording.cant_browser';
}
