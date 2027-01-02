/**
 * callingTypes.ts
 * Type definitions, interfaces, and constants for calling functionality
 */

import type { AudioProcessingMode, EffectiveCallTransport, CallTransportMode, SpatialAudioMode } from './mediaRuntime';
import type { SpatialRenderMode, SpatialPosition } from './audio/spatialEngine';
import type { DirectCallRoute } from './callRouteHandshake';
import type { PictureKind } from './pictureBrake';

// ============================================================================
// Interfaces
// ============================================================================

export interface Call {
	userId: string;
	username: string;
	stream: MediaStream;
	/** The way to this person's computer is not there yet, it broke, or it carries no picture now: none arrives in `stream`. */
	isDown?: boolean;
	isVideoEnabled: boolean;
	/** Sound arrives over this connection. Whether Wabi plays it, or the server's copy of it, is another matter. */
	isAudioEnabled: boolean;
	/** Only LiveKit says it here. Everybody else who speaks is in `speakingUsers`. */
	isSpeaking: boolean;
	sfu?: boolean;
}

export interface IncomingCall {
	/** This ringing and no other: the same person can ring again a moment later. Absent from an older server. */
	ringId?: string;
	userId: string;
	username: string;
	isVideoCall: boolean;
	channelId?: string;
	channelName?: string;
	/** Direct calls: the routes the caller's app permits. Absent from an older app or server. */
	routes?: DirectCallRoute[];
	/** Direct calls: what their device says about itself, so that the call can be locked (callLocks.ts). null: an older app. Absent from an older server. */
	lock?: string | null;
}

export interface OutgoingCall {
	targetUserId?: string;
	requestId?: string;
	channelId?: string;
	channelName?: string;
	username: string;
	isVideoCall: boolean;
	startedAt: number;
	status?: 'connecting' | 'ringing';
	scope: 'direct' | 'group';
	localDisplayName?: string;
	/** Direct calls: the routes this app offered; the returned plan must stay within them. */
	routes?: DirectCallRoute[];
}

export interface GroupCallRingingTarget {
	stableUserId: string;
	username: string;
}

export interface ActiveVoiceChannel {
	id: string;
	name: string;
}

export interface ActiveGroupCall {
	id: string;
	name: string;
}

export interface ScreenShare {
	userId: string;
	username: string;
	stream: MediaStream;
	channelId?: string;
}

/** Local capture/signaling lease. This is not a server authorization grant. */
export interface CallMediaScope {
	channelId?: string;
	peerUserId?: string;
	current: () => boolean;
}

export type ConnectionLifecycleState =
	| 'idle'
	| 'signaling'
	| 'connecting'
	| 'connected'
	| 'reconnecting'
	| 'disconnected'
	| 'failed';

export interface CallConnectionDiagnostics {
	pingMs: number | null;
	jitterMs: number | null;
	outboundPacketLossPct: number | null;
	inboundPacketLossPct: number | null;
	outboundKbps: number | null;
	inboundKbps: number | null;
	connectionState: ConnectionLifecycleState;
	updatedAt: number | null;
	/** 2026-08-27 — transport-agnostic packet totals (WebRTC getStats or
	 * wabidb relay envelope counters; null when the source doesn't report). */
	packetsSent?: number | null;
	packetsReceived?: number | null;
	/** Server-relay calls only: audio waiting to be played, audio thrown away because it arrived
	 * faster than it could be played, and times playback ran out mid-stream, since joining. */
	playbackBufferMs?: number | null;
	playbackCutMs?: number | null;
	playbackGaps?: number | null;
	/** Which transport produced this sample ('webrtc' | 'wabidb' | null). */
	source?: 'webrtc' | 'wabidb' | null;
	/** Direct connections only: whether a call helper (a TURN relay) carries them. Null while that is not known. */
	throughHelper?: boolean | null;
}

export interface PeerConnectionState {
	pc: RTCPeerConnection;
	type: 'call' | 'screen-share-outbound' | 'screen-share-inbound';
	targetId: string;
	username: string;
	channelId?: string;
	/** The call that shows its pictures (CallSessionManager id). */
	viewSessionId: string;
	lifecycleState: ConnectionLifecycleState;
	mediaRequestId?: string;
	iceCandidateQueue: RTCIceCandidateInit[];
	hasRemoteDescription: boolean;
	// Negotiation of a running call (callNegotiation.ts).
	answersOffer?: boolean;
	keepsConnection?: boolean;
	camera?: MediaStreamTrack | null;
	saidCamera?: boolean;
	remoteCamera?: boolean;
	heldBack?: PictureKind[];
	saidHeldBack?: string;
	remoteHeldBack?: PictureKind[];
	tooMuchHere?: boolean;
	tooMuchThere?: boolean;
	hearsYou?: boolean;
	saidHearsYou?: boolean;
	remoteHearsYou?: boolean;
	/** In a group: that one has lost the way through the server. */
	cutOff?: boolean;
	remoteCertificate?: string;
	offerWaiting?: boolean;
	closed?: Promise<never>;
	close?: () => void;
	answerTimer?: ReturnType<typeof setTimeout>;
	recoveryTimer?: ReturnType<typeof setTimeout>;
}

export type SenderMediaKind = 'audio' | 'video';
export type VideoSource = 'camera' | 'screen-share';

export type EffectiveAudioProcessingMode = 'dsp' | 'rnn' | 'studio';

export interface DspAudioPipeline {
	context: AudioContext;
	sourceNode: MediaStreamAudioSourceNode;
	highPass: BiquadFilterNode;
	lowPass: BiquadFilterNode;
	notch: BiquadFilterNode;
	compressor: DynamicsCompressorNode;
	destination: MediaStreamAudioDestinationNode;
	outputTrack: MediaStreamTrack;
}

export interface LocalAudioCaptureSession {
	sourceStream: MediaStream;
	outputTrack: MediaStreamTrack;
	mode: EffectiveAudioProcessingMode;
	pipeline?: DspAudioPipeline;
}

export interface SpeakingMonitor {
	intervalId: number;
	analyser: AnalyserNode;
	source: MediaStreamAudioSourceNode;
	data: Uint8Array;
}

// ============================================================================
// Constants
// ============================================================================

export const CAMERA_CONSTRAINTS: MediaTrackConstraints = {
	width: { ideal: 1280, max: 1920 },
	height: { ideal: 720, max: 1080 },
	frameRate: { ideal: 24, max: 30 }
};

export const SPEAKING_RMS_THRESHOLD = 0.045;
export const SPEAKING_POLL_INTERVAL_MS = 120;
/** How long somebody stays marked after the last sound of theirs. */
export const SPEAKING_HOLD_MS = 700;

export const PERFORMANCE_GUARD_SAMPLE_MS = 1000;
export const PERFORMANCE_GUARD_LAG_THRESHOLD_MS = 220;
export const PERFORMANCE_GUARD_REQUIRED_STRIKES = 3;

export const MEDIA_GATEWAY_RENEW_MS = 120_000;
export const MEDIA_GATEWAY_RENEW_FAILURE_LIMIT = 2;
export const MEDIA_GATEWAY_WATCHDOG_MS = 30000;
export const MEDIA_GATEWAY_RUNTIME_POLL_MS = 20_000;

export const LIVEKIT_TOKEN_REFRESH_BUFFER_MS = 60_000;
export const LIVEKIT_TOKEN_REFRESH_BASE_RETRY_MS = 3_000;
export const LIVEKIT_TOKEN_REFRESH_MAX_RETRY_MS = 30_000;
export const LIVEKIT_TOKEN_REFRESH_MAX_RETRIES = 3;

