/**
 * callRecordingTypes.ts
 * Type definitions and preset configurations for call recording
 */

import type { RenderTile } from './callRenderModel';
import type { CallRecordingStemMode } from './mediaRuntime';

export type CallRecordingMode = 'audio' | 'video';
export type CallRecordingPreset = 'podcast' | 'class' | 'creator';
export type CallRecordingStatus = 'idle' | 'recording' | 'saving';

export interface CallRecordingPresetConfig {
	width: number;
	height: number;
	frameRate: number;
	audioBitsPerSecond: number;
	videoBitsPerSecond: number;
}

/** Why there is no recording, or why it ended by itself. The words are `recording.problem_<kind>`. */
export type CallRecordingProblem = 'no-sign' | 'old-server' | 'failed' | 'call-ended' | 'sign-refused' | 'broke-off' | 'no-room' | 'empty' | 'only-voices';

export interface CallRecordingState {
	status: CallRecordingStatus;
	/** Asked for; nothing is recorded yet. */
	starting: boolean;
	/** The others can't be told at the moment, so nothing is recorded. */
	paused: boolean;
	mode: CallRecordingMode | null;
	startedAt: number | null;
	/** Without the pauses. */
	elapsedMs: number;
	problem: CallRecordingProblem | null;
}

/** One file of a finished recording. */
export interface FinishedFile {
	id: string;
	fileName: string;
	blob: Blob;
	/** Where the desktop app wrote it. */
	path: string | null;
	/** Handed over to the person: written into the folder, or given to the browser as a download. */
	saved: boolean;
}

/** What the card after a recording shows. */
export interface FinishedRecording {
	/** Server and account of the one who recorded it. */
	owner: string;
	/** The recording first, then the single voices if they were asked for. */
	files: FinishedFile[];
	/** Made by a page that was closed or crashed before it could save. */
	leftBehind: boolean;
	startedAt: number;
	/** Why it ended, when nobody pressed Stop. */
	problem: CallRecordingProblem | null;
}

export interface PictureNote { words: string; blank: boolean }

export interface CallRecordingSnapshot {
	activeCalls: any[];
	screenShares: any[];
	isInCall: boolean;
	isSharing: boolean;
	isMuted: boolean;
	isVideoOff: boolean;
	isLocalSpeaking: boolean;
	/** Who of the others is heard right now. */
	speaking: ReadonlySet<string>;
	localStream: MediaStream | null;
	localScreenStream: MediaStream | null;
	/** The calls that are recorded, by the ids their sound and their pictures go by. */
	sessionIds: string[];
	/** Everybody else in them, also people whose picture and sound come over the server. */
	people: { userId: string; username: string; isMuted?: boolean }[];
	myName: string;
	/** Pictures that come over the server: `user-2:camera`, `user-2:screen`. */
	remoteVideo: Map<string, MediaStream>;
	/** What stands at one of those that a weak line holds up, by the same names. `blank`: its last picture would only look as if somebody sat very still. */
	pictureNotes: Map<string, PictureNote>;
	/** What this device sends over the server itself. */
	localVideo: Map<'camera' | 'screen', MediaStream>;
	/** What this person picked in the call, the last one first. */
	picks?: string[];
}

export interface CallRecordingStartOptions {
	mode?: CallRecordingMode;
	preset?: CallRecordingPreset;
	respectLocalMute?: boolean;
	stemMode?: CallRecordingStemMode;
}

export interface RecordingAudioInput {
	id: string;
	stream: MediaStream;
	gain: number;
}

export interface TileRect {
	tile: RenderTile;
	x: number;
	y: number;
	width: number;
	height: number;
}

/** An extra file with one voice in it. */
export interface StemSpec {
	id: string;
	name: string;
	resolveInputs: (snapshot: CallRecordingSnapshot, respectLocalMute: boolean) => RecordingAudioInput[];
}

export const INITIAL_STATE: CallRecordingState = {
	status: 'idle',
	starting: false,
	paused: false,
	mode: null,
	startedAt: null,
	elapsedMs: 0,
	problem: null
};

export const PRESETS: Record<CallRecordingPreset, CallRecordingPresetConfig> = {
	podcast: {
		width: 1280,
		height: 720,
		frameRate: 24,
		audioBitsPerSecond: 160_000,
		videoBitsPerSecond: 2_200_000
	},
	class: {
		width: 1280,
		height: 720,
		frameRate: 30,
		audioBitsPerSecond: 128_000,
		videoBitsPerSecond: 3_600_000
	},
	creator: {
		width: 1920,
		height: 1080,
		frameRate: 30,
		audioBitsPerSecond: 160_000,
		videoBitsPerSecond: 8_000_000
	}
};

/**
 * What a recording is written as, best first. MP4 only with H.264 and AAC inside, because that is the
 * one that opens everywhere; Chromium also puts VP9 and Opus into an .mp4, which many players refuse, so
 * a browser without H.264 gets a .webm that is what it says. The level (1F, 28) is the smallest that
 * holds the picture: 720p and 1080p, both at 30 pictures a second.
 */
export function mimeCandidates(mode: CallRecordingMode, preset: Pick<CallRecordingPresetConfig, 'height'>): string[] {
	if (mode === 'audio') return ['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm', 'audio/mp4'];
	const level = preset.height > 720 ? '28' : '1F';
	return [
		`video/mp4;codecs=avc1.6400${level},mp4a.40.2`,
		`video/mp4;codecs=avc1.42E0${level},mp4a.40.2`,
		'video/webm;codecs=vp9,opus',
		'video/webm;codecs=vp8,opus',
		'video/webm',
		'video/mp4'
	];
}
