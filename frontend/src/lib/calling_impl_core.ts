import { get } from 'svelte/store';
import { gatePeerMicrophone, microphoneOf, releasePeerMicrophones, replacePeerMicrophone, restPeerMicrophone } from './peerMicrophone';
import { requestVoiceAdmission, requestGroupCallAnswer, requestGroupCallStart, requestGroupCallReadmission, type GroupAdmission, type GroupCard } from './voiceAdmission';
import { _, currentLocale } from './i18n';
import { callRefusedOnPhone } from './refusedOnPhone';
import { getVoiceAdmission, isMutedByRoom, keepRoomMute, keptRoomMute, setMutedByRoom, updateVoiceRestrictions, voiceAdmissionBlocksMicrophone } from './voiceAdmissionState';
import { voiceRestrictionText } from './voiceRestrictionText';
import { NoMediaHereError } from './noMediaHere';
import { VoiceTimeoutError, voiceTimeoutText } from './voiceTimeout';
import { registerCallSocketOwner } from './callSocketLifecycle';
import { installCallBackgroundSupport } from './callBackgroundSupport';
import { directCallName } from './callSessionTypes';
import { personById } from './callPeople';
import { serverMembers, users } from './presenceIdentity';
import { OutgoingRingDeadline, noAnswerNotice, noteDecline } from './callRinging';
import { captureGroupAccess, groupMembership } from './groupAccess';
import { ensureChannelMembership } from './api/channelAccess';
import { untilAborted } from './apiRequest';
import type { Socket } from 'socket.io-client';
import { brandName } from './branding';
import { isFailedModuleLoad } from './failedScreenLoad';
import { showToast } from './toast';
import { forgetTroubles, tellTrouble } from './pictureTrouble';
import type { PictureKind } from './pictureBrake';
import { disconnectWabidbCall, disconnectWabidbChannel, connectWabidbCall, syncWabidbCapture, wabidbTransportLive, wabidbVideoTransportLive, wabidbStartVideo, wabidbStopVideoSource, setWabidbSpatialPosition, wabidbSayWhatIsOff, wabidbSendsVideo, wabidbSomebodyCame, wabidbStopRemoteVideo, wabidbForget, wabidbSayGone, serverWay } from './callingWabidb';
import { addStub, peekPanel } from './layoutStoreRightPanel';
import { isMobile, rightPanelMode } from './layoutStoreStates';
import {
	configureLivekitTokenRefresh
} from './callingLivekitTokenRefresh';
import { disconnectLivekitSfu,
	connectLivekitSfu,
	getLivekitRoom,
	getLivekitChannelId,
	initLivekitDeps,
	resolveVoiceParticipantLabel
} from './callingLivekit';
export {
	canScreenShare,
	startScreenShare,
	stopScreenShare,
	createScreenShareOffer,
	handleScreenShareOffer,
	handleScreenShareAnswer,
	handleScreenShareIceCandidate,
	screenShareTargetsCurrent,
	rejectScreenShare
} from './callingScreenShare';
import { initScreenShareDeps, cancelChannelScreenShare, screenShareLostItsWay, stopScreenShare, stopEndedScreenShare } from './callingScreenShare';
import {
	acceptAnswer, acceptOffer, carriesCamera, changesConnection, expectCamera, hear, makeAnswer, makeOffer, offerNeeded, saidAll, setPeerCamera, watchClosing, whileOpen, word,
	PeerQueue, type CallDescription
} from './callNegotiation';
import { connectWithFallback, refuseEmptyChain, COMMUNITY_VOICE_P2P_REFUSAL, type CallSurface } from './callingFallback';
import { hasPeerConnection, requirePeerConnection } from './mediaCapabilities';
import {
	DirectRouteTracker,
	agreeDirectRoute,
	directRoutesFor,
	type DirectCallRoute,
	type DirectRoutePlan
} from './callRouteHandshake';
import { voiceChannelMembers, _updateVoiceChannelMember, _removeVoiceChannelMember } from './presenceStore';
import { getStoredUsername, onAuthSessionCleared } from './authSession';
import { getServerUrl, normalizeServerUrl } from './serverUrl';
import { callAccountId } from './callIdentity';
import { clearActiveAudioCaptureSession,
	prepareActiveAudioCaptureSession,
	getActiveAudioCaptureSession,
	getRTCConfig,
	requestCameraStream,
	type CameraWish,
	assertMediaDevicesAvailable
} from './audioCapture';
import {
	startLocalSpeakingMonitor,
	startRemoteSpeakingMonitor,
	stopAllRemoteSpeakingMonitors,
	stopLocalSpeakingMonitor,
	stopRemoteSpeakingMonitor
} from './callingAudioMonitors';
import {
	resetCallConnectionDiagnostics,
	startCallDiagnosticsPolling,
	stopCallDiagnosticsPolling
} from './callingDiagnostics';
import { letPicturesGo } from './directLineWatch';
import { prefetchTurnCredentials } from './turnConfig';
import { getSocket } from './socketConnection';
import { playCallActionSound, type CallSoundOptions } from './callSounds';
import { callSessionManager, callSessions, focusedCallSessionId } from './callSessionManager';
import { registerPeerAudioReceiver, releasePeerAudioReceivers } from './peerAudioPlayback';
import { channels as channelListStore } from './channelStore';
import { detachSession as detachSessionAudioChain, detachAllSessions as detachAllSessionAudioChains, setGraphOutputMuted } from './callAudioGraph';
import { resolveActiveTransport } from './callingTransport';
import {
	getStoredCallMuteBehavior,
	getStoredCallTransportMode,
	setCallTransportMode,
	getStoredAudioProcessingMode,
	getStoredSpatialAudioSettings,
	setSpatialAudioEnabled
} from './mediaRuntime';
import { SpatialAudioEngine, type SpatialPosition } from './audio/spatialEngine';
import {
	assignStableSeatOrder,
	computeSpatialPosition,
	resolveSpatialRuntimeMode,
	saveSpatialSeats,
	sortByUserId
} from './callingSpatialRuntime';
import {
	addOptimizedTrack,
	dropOrphanIceCandidates,
	flushIceCandidateQueue as flushQueuedIceCandidates,
	flushOrphanIceCandidates,
	getConnectionKey,
	keyTypeFromPCType,
	optimizeSender,
	queueIceCandidate as queuePendingIceCandidate
} from './callingWebrtcHelpers';
import {
	markExperimentalWabidbCallAttempt,
	type ExperimentalWabidbCallScope
} from './experimentalWabidbCalls';
import { clearAllRecordingPresence, recordedHere, removeDirectRecordingParticipant } from './callRecordingPresence';
import { beginGroupLock, beginLock, bringLocks, channelLockOf, channelLockOver, channelLockWaits, endChannelLock, endChannelLocks, endLock, livekitCarries, lockFor, roomLockFor, signed, taken, whenForged } from './callLocks';
import { stableUserPrefix } from './pictureStreams';
import {
	PERFORMANCE_GUARD_SAMPLE_MS,
	PERFORMANCE_GUARD_LAG_THRESHOLD_MS,
	PERFORMANCE_GUARD_REQUIRED_STRIKES,
	type Call,
	type ScreenShare,
	type GroupCallRingingTarget,
	type IncomingCall,
	type CallConnectionDiagnostics,
	type ConnectionLifecycleState,
	type PeerConnectionState,
	type CallMediaScope
} from './callingTypes';
export type {
	Call,
	IncomingCall,
	OutgoingCall,
	GroupCallRingingTarget,
	ActiveVoiceChannel,
	ActiveGroupCall,
	ScreenShare,
	CallConnectionDiagnostics,
	ConnectionLifecycleState,
	PeerConnectionState,
	SenderMediaKind,
	VideoSource,
	EffectiveAudioProcessingMode,
	DspAudioPipeline,
	LocalAudioCaptureSession,
	SpeakingMonitor
} from './callingTypes';
export {
	activeCalls,
	screenShares,
	incomingCall,
	outgoingCall,
	groupCallRingingTargets,
	isInCall,
	isSharing,
	isMuted,
	isDeafened,
	isVideoOff,
	isLocalSpeaking,
	localStream,
	localScreenStream,
	connectionState,
	speakingUsers,
	callConnectionDiagnostics,
	activeVoiceChannel,
	activeGroupCall,
	activeCallSessionId,
	callMode,
	channelCallPanelOpen,
	channelCallPanelSessionId,
	voiceChannelNotice,
	audioProcessingRuntimeStatus,
	callTransportState,
	listeningVoiceChannels,
	voiceTransmitMode,
	spatialAudioRuntimeStatus,
	spatialAudioDiagnostics,
	spatialSeatDebugState,
	sfuMediaActive
} from './callingStateStores';
import {
	activeCalls,
	screenShares,
	isInCall,
	isSharing,
	isMuted,
	isDeafened,
	isVideoOff,
	isLocalSpeaking,
	localStream,
	localScreenStream,
	connectionState,
	speakingUsers,
	callConnectionDiagnostics,
	activeVoiceChannel,
	activeGroupCall,
	activeCallSessionId,
	callMode,
	channelCallPanelOpen,
	channelCallPanelSessionId,
	voiceChannelNotice,
	audioProcessingRuntimeStatus,
	callTransportState,
	listeningVoiceChannels,
	voiceTransmitMode,
	spatialAudioRuntimeStatus,
	spatialAudioDiagnostics,
	spatialSeatDebugState,
	sfuMediaActive,
	callOfflineNotice,
	cameraFacing,
	incomingCall,
	outgoingCall,
	groupCallRingingTargets
} from './callingStateStores';

/**
 * WO-5: resolve a channel's display name for call surfaces. Voice sessions
 * used to carry the raw channel id ("ch_1f2e") as their name, so cards,
 * chips and notices showed the id instead of "voice" / "derek's speaking
 * corner". Falls back to the id only when the channel list has not
 * hydrated the channel yet.
 */
function resolveVoiceChannelDisplayName(channelId: string): string {
	const match = get(channelListStore).find((channel) => channel.id === channelId);
	const name = match?.name?.trim();
	return name || channelId;
}

// ============================================================================
// Private State
// ============================================================================

// Single map for ALL peer connections (calls and screen shares)
// Keys are composite: `${targetId}:call`, and for screens `:screen-out` (mine to them) or `:screen-in`
const peerConnections = new Map<string, PeerConnectionState>();

/** Offers, answers, addresses and camera changes of one call connection never overlap. */
const callSignals = new PeerQueue();

// Track call participants for targeted cleanup
const callParticipants = new Set<string>();
const voiceParticipantLabels = new Map<string, string>();
let activeVoiceChannelId: string | null = null;
let runtimeAudioModeOverride: 'dsp' | null = null;
let performanceGuardInterval: number | null = null;
let performanceLagStrikeCount = 0;
let performanceFallbackApplied = false;
let remoteVideoMuteDebounceTimers = new Map<string, number>();
let spatialAudioEngine: SpatialAudioEngine | null = null;
let spatialFallbackNoticeShown = false;
const callSpatialSeatMap = new Map<string, number>();
const shareSpatialSeatMap = new Map<string, number>();

// Multi-call session keys. `activeCallSessionId` tracks the DM/group call while
// `activeVoiceChannelId` tracks the primary voice channel. Both can be non-null
// at once so a call can coexist with a listen-only (TeamSpeak-style) voice
// channel.
function directCallSessionKey(targetUserId: string): string {
	return `direct:${targetUserId}`;
}

function groupCallSessionKey(channelId: string): string {
	return `group:${channelId}`;
}

// ============================================================================
// Direct-call route handshake (rules and timing live in callRouteHandshake.ts)
// ============================================================================

/** Shown to both people when their Call route settings share no route. */
export const DIRECT_ROUTE_MISMATCH_NOTICE =
	'This call cannot connect: one of you allows only direct calls and the other only calls through the server. ' +
	'Change Call route in Settings › Audio & video.';

let directRouteContext: { socket: Socket; displayName: string } | null = null;
const directRoutes = new DirectRouteTracker({
	switchToRelay: (peerId, byPeer) => { void moveDirectCallToRelay(peerId, byPeer); },
	notifyPeer: (peerId, route) => {
		const socket = directRouteContext && liveSocket(directRouteContext.socket);
		if (socket?.connected) socket.emit('call-route-change', { targetId: peerId, route });
	},
	directOnlyFailed: (peerId) => {
		if (!directCallCurrent(peerId)) return;
		// A server-first call reaches here only after its relay already failed.
		pushVoiceChannelNotice(directRoutes.planFor(peerId)?.primary === 'wabidb'
			? 'This call could not connect through the server or directly.'
			: 'Could not connect directly. This call allows direct connections only, so it cannot use the server instead.');
	}
});

/** The other person of the direct call that goes on now. */
function directCallPeer(): string | null {
	const session = get(activeCallSessionId);
	return session?.startsWith('direct:') ? session.slice('direct:'.length) : null;
}

function directCallCurrent(peerId: string): boolean {
	return get(callMode) === 'direct' && get(activeCallSessionId) === directCallSessionKey(peerId);
}

/** The route badge must name the route the call is really on, not the stored setting. */
function noteDirectRoute(route: DirectCallRoute, isFallback: boolean, reason: string): void {
	callTransportState.update((state) => ({
		...state,
		mode: getStoredCallTransportMode(),
		activeTransport: route,
		isFallback,
		reason,
		checkedAt: Date.now()
	}));
}

function beginDirectRoute(socket: Socket, peerId: string, plan: DirectRoutePlan, displayName: string): void {
	directRouteContext = { socket, displayName };
	directRoutes.begin(peerId, plan);
	noteDirectRoute(plan.primary, false, plan.primary === 'p2p' ? 'direct_agreed' : 'server_agreed');
}

/** Goes up with the end of each direct call: work for an earlier one knows by it that it is too late. */
let directCalls = 0;
function endDirectRoute(): void {
	directCalls++;
	directRoutes.end();
	directRouteContext = null;
	stopRelayWait();
	endLock();
}

/**
 * Whether a direct call with this person may open any direct connection (call
 * media, camera or screen share). A negotiated call follows its plan. An
 * un-negotiated one (the other app or the server is older and skipped the
 * handshake) follows this device's own setting, so "Through this server only"
 * holds for 1:1 calls whatever the other side runs.
 */
export function directConnectionsAllowed(peerId: string): boolean {
	return directRoutes.planFor(peerId)
		? directRoutes.permitsDirect(peerId)
		: directRoutesFor(getStoredCallTransportMode(), hasPeerConnection()).includes('p2p');
}

/** Whether a direct *call* offer from this person is answered. */
function answersDirectCallOffer(peerId: string): boolean {
	return directRoutes.planFor(peerId) ? directRoutes.acceptsDirectOffer(peerId) : directConnectionsAllowed(peerId);
}

/** The other side of a direct call reports that it left the agreed route. */
export function handleDirectRouteChange(senderId: string, route: unknown): void {
	if (directCallCurrent(senderId)) directRoutes.peerSwitched(senderId, route);
}

/**
 * The way of a direct call through the server waits for the connection to the server: it was lost with
 * the earlier one, or the direct way was lost while there was none. It gets this long to come back.
 */
const RELAY_WAIT_MS = 45_000;
const RELAY_RETRY_MS = 3_000;
type RelayWait = {
	peerId: string;
	socket: Socket;
	/** The call leaves its direct way, rather than coming back to the server. */
	moves: boolean;
	/** The connection it is being joined over now. */
	over: Socket | null;
	limit: ReturnType<typeof setTimeout>;
};
let relayWait: RelayWait | null = null;

/** Whether sound and pictures go from browser to browser now, whatever became of the relay. */
function directWayOpen(peerId: string): boolean {
	return peerConnections.get(getConnectionKey(peerId, 'call'))?.pc.connectionState === 'connected';
}

function waitForRelay(peerId: string, socket: Socket, moves = false): void {
	if (relayWait) return;
	if (!directWayOpen(peerId)) {
		callSessionManager.markReconnecting(directCallSessionKey(peerId));
		connectionState.set('reconnecting');
	}
	const expire = () => {
		if (directWayOpen(peerId) && relayWait) relayWait.limit = setTimeout(expire, RELAY_WAIT_MS);
		else endLostDirectCall(peerId, 'calls.ended_no_connection');
	};
	relayWait = { peerId, socket, moves, over: null, limit: setTimeout(expire, RELAY_WAIT_MS) };
}

function stopRelayWait(): void {
	clearTimeout(relayWait?.limit);
	relayWait = null;
}

/** The connection to the server is gone, and with it the way of a direct call that goes through it. */
function suspendDirectRelay(socket: Socket): void {
	const peerId = directCallPeer();
	if (!peerId) return;
	if (!relayWait && callSessionManager.get(directCallSessionKey(peerId))?.transport !== 'wabidb') return;
	void disconnectWabidbChannel(peerId, { notifyServer: false });
	waitForRelay(peerId, socket);
	if (relayWait) relayWait.over = null;
}

/** Over this connection, if a direct call waits for its way through the server. */
function resumeDirectRelay(socket: Socket): void {
	const wait = relayWait;
	if (!wait || !socket.connected || wait.over === socket || serverOf(socket) !== serverOf(wait.socket)) return;
	wait.over = socket;
	// That the call left its direct way may have been lost with the earlier connection.
	if (directRoutes.planFor(wait.peerId)?.primary === 'p2p') socket.emit('call-route-change', { targetId: wait.peerId, route: 'wabidb' });
	if (wait.moves) void moveDirectCallToRelay(wait.peerId, false);
	else void joinDirectRelay(wait.peerId, socket);
}

function endLostDirectCall(peerId: string, reason: string): void {
	if (!directWayOpen(peerId)) breakOffDirectCall(peerId, reason);
}

/** The microphone and the camera are off after this, and the other side hears of it. */
function breakOffDirectCall(peerId: string, reason: string): void {
	if (!directCallCurrent(peerId)) return;
	const socket = relayWait?.socket ?? directRouteContext?.socket ?? getSocket();
	if (socket) sayItIsOver(socket, 'call-end', { participants: [peerId] });
	handleDirectCallFailure(peerId, 'error', get(_)(reason));
}
whenForged((peerId) => breakOffDirectCall(peerId, 'calls.lock_wrong'));

/** The relay hears nothing of the other side any more, or that they hang up (`said`). */
export function handleDirectPeerGone(peerId: string, said: boolean): void {
	if (!said) endLostDirectCall(peerId, 'calls.ended_alone');
	else if (directCallCurrent(peerId)) handleRemoteDirectCallEnded(peerId);
}

/**
 * Direct could not connect, or the other side already moved: continue the same
 * call through this server's relay. Both sides do this, so they meet on the
 * relay session named after the two accounts.
 */
async function moveDirectCallToRelay(peerId: string, byPeer: boolean): Promise<void> {
	const context = directRouteContext;
	if (!context || !directCallCurrent(peerId)) return;
	const socket = liveSocket(context.socket);
	if (!socket.connected) return waitForRelay(peerId, context.socket, true); // resumeDirectRelay does it
	console.warn(`[Calling] Direct route unavailable (${byPeer ? 'the other side moved' : 'no direct connection'}); continuing through the server relay`);
	cleanupPeerConnection(getConnectionKey(peerId, 'call'));
	const screen = peerConnections.get(getConnectionKey(peerId, 'screen-out'));
	if (screen) void letPicturesGo(screen.pc); // nobody looks at the line for it any more
	noteDirectRoute('wabidb', true, 'fallback_wabidb_after_p2p');
	connectionState.set('connecting');
	pushVoiceChannelNotice('Direct connection unavailable. This call now goes through the server.');
	await joinDirectRelay(peerId, socket);
}

/** Connects a running direct call through the server, with the microphone and camera as they are. */
async function joinDirectRelay(peerId: string, socket: Socket): Promise<void> {
	const call = directCalls, socketId = socket.id;
	const sameCall = () => directCalls === call && directCallCurrent(peerId) && directRoutes.routeFor(peerId) !== 'p2p';
	const current = () => sameCall() && socket.connected && socket.id === socketId;
	/** The server connection went away in the middle: go on over the next one, now or when it comes. */
	const interrupted = () => {
		if (!sameCall()) return;
		waitForRelay(peerId, socket);
		resumeDirectRelay(liveSocket(socket));
	};
	try {
		await connectWabidbCall(socket, peerId, directRouteContext?.displayName ?? `${brandName} User`, undefined, peerId);
		if (!current()) return interrupted();
		stopRelayWait();
		callSessionManager.markConnected(directCallSessionKey(peerId), 'wabidb');
		await resumeRelayCamera(peerId, current);
		wabidbSayWhatIsOff(peerId);
	} catch (error) {
		if (!current()) return interrupted();
		const wait = relayWait;
		if (wait) {
			// After a restart everybody comes back at once and some are refused: ask again a little later.
			console.warn('[Calling] The relay did not let this call in yet:', error);
			setTimeout(() => {
				if (relayWait !== wait || wait.over !== socket) return;
				wait.over = null;
				resumeDirectRelay(liveSocket(socket));
			}, RELAY_RETRY_MS);
			return;
		}
		console.error('[Calling] Relay fallback failed:', error);
		await disconnectWabidbChannel(peerId).catch(() => {});
		if (!current()) return;
		socket.emit('call-end', { participants: [peerId] });
		handleDirectCallFailure(peerId, 'error', 'Could not connect this call directly or through the server.');
	}
}

/**
 * A relay was built anew, in the middle of a call too: a camera that is on goes out over it. When it cannot,
 * it is switched off, because the button must not say "on" while nobody gets a picture.
 */
export async function resumeRelayCamera(destination: string, current: () => boolean): Promise<void> {
	const stream = get(localStream), camera = stream?.getVideoTracks() ?? [];
	if (get(isVideoOff) || !camera.length || wabidbSendsVideo('camera', destination) || peerConnections.has(getConnectionKey(destination, 'call'))) return;
	const started = wabidbVideoTransportLive(destination) && await wabidbStartVideo(
		'camera', new MediaStream(camera.map(track => track.clone())), destination, current
	).catch(() => false);
	if (started || !current() || camera.some((track) => !stream?.getVideoTracks().includes(track))) return; // another one took over meanwhile
	for (const track of camera) { stream?.removeTrack(track); track.stop(); }
	isVideoOff.set(true);
	showToast(get(_)('calls.camera_no_relay'), 'warning');
}

/** The camera of the voice room this person is in, after its relay was built anew. */
async function resumeRoomCamera(channelId: string, wanted: () => boolean): Promise<void> {
	const scope = captureCallMediaScope();
	if (scope?.channelId === channelId) await resumeRelayCamera(channelId, () => wanted() && scope.current());
}

/** The camera that somebody asked for in a call. The next call begins with the usual one, and so does the voice room this one was taken from. */
const cameraWishes = new WeakMap<MediaStream, CameraWish>();
function forgetCameraWish(): void {
	const stream = get(localStream);
	if (stream) cameraWishes.delete(stream);
}
/** Whether a video call that begins has to open a camera. One that was asked for in the voice room before goes off first: a phone opens only one at a time. */
function needsCamera(stream: MediaStream): boolean {
	if (cameraWishes.has(stream)) stopCallCamera();
	return !stream.getVideoTracks().length;
}
/** The stream of a call does not say by itself that a camera came into it. */
const cameraCame = () => localStream.update((stream) => stream);

/** A camera that stops by itself, because it was unplugged or another app took it, is off for everybody, and its owner is told. */
async function openCamera(wish?: CameraWish, before?: string): Promise<MediaStream> {
	const stream = await requestCameraStream(wish, before);
	for (const track of stream.getVideoTracks()) track.addEventListener('ended', () => {
		const mine = get(localStream);
		if (get(isVideoOff) || !mine?.getVideoTracks().includes(track)) return;
		showToast(get(_)('calls.camera_stopped'), 'warning');
		if (captureCallMediaScope()?.current()) { void toggleVideo(getSocket() ?? undefined); return; }
		// A group call without a connection has nobody to tell. It comes back without a camera.
		mine.removeTrack(track);
		isVideoOff.set(true);
	}, { once: true });
	return stream;
}

// A group call has one local owner from the user's click through teardown.
// Membership revisions are not enough: remove -> re-add must not revive an
// older permission request, peer negotiation, or transport fallback.
type GroupCallRun = {
	channelId: string; socket: Socket; socketId: string | undefined;
	controller: AbortController; access: () => boolean;
	ready: Promise<void>; prepared: () => void; rejectReady: (error: unknown) => void;
	operation: Promise<MediaStream>; entering?: Promise<void>;
	established: boolean; cameraTracks: Set<MediaStreamTrack>; disconnected: () => void;
	suspended: boolean; membershipRevision: string; name: string; localName: string;
	/** Answers a ring, rather than starting the call. */
	answers?: boolean;
	/** Started or answered as a video call. */
	pictures: boolean;
	/** How often each person has left this call. */
	departures: Map<string, number>;
	/** When each person left it last. */
	leftAt: Map<string, number>;
};
let groupCallRun: GroupCallRun | null = null;
const outgoingRingDeadline = new OutgoingRingDeadline();
let nextDirectCallRequest = 0;

function groupRunCurrent(run: GroupCallRun): boolean {
	return groupCallRun === run && !run.suspended && !run.controller.signal.aborted && run.access() &&
		run.socket.connected && run.socket.id === run.socketId;
}
/** Whether somebody has stayed in the call from now on. What they sent can wait here, for the
 * microphone or for its turn, while they leave; it must not bring them back on screen. */
function staysInCall(run: GroupCallRun, userId: string): () => boolean {
	const seen = run.departures.get(userId);
	return () => run.departures.get(userId) === seen;
}
function checkGroupRun(run: GroupCallRun): void {
	if (!groupRunCurrent(run) || !run.socket.connected || run.socket.id !== run.socketId) {
		throw new DOMException('Group call cancelled or connection changed', 'AbortError');
	}
}

/** What the page does for the lock of a channel (callLocks.ts). Whoever can hear what goes on there stands in it, whatever else this page
 * was told: that is what `here` is for. */
const pageOf = (channelId: string, here: (userId: string) => void) => ({
	here,
	cut(userId: string): void {
		for (const [key, state] of peerConnections) if (state.channelId === channelId && stableUserPrefix(state.targetId) === userId) cleanupPeerConnection(key);
	}
});

/** Asks the server to be let into the call of a group, or back into it, with what this device says about its keys. When this is done,
 * it is clear whether the call is locked, and the sign says so. The lock stays when the connection to the server is a new one. */
async function admitted(run: GroupCallRun, ask: (card: GroupCard) => Promise<GroupAdmission>): Promise<GroupAdmission> {
	const { channelId } = run;
	await bringLocks();
	checkGroupRun(run);
	const lock = channelLockOf(channelId) ?? beginGroupLock(channelId, pageOf(channelId, (userId) => {
		if (callSessionManager.get(channelId)?.participants.every((one) => one.userId !== userId)) showInGroupCall(channelId, userId);
	}));
	const card = await channelLockOver(channelId, run.socket);
	checkGroupRun(run);
	const admission = await ask(card);
	checkGroupRun(run);
	await lock.with(admission.with, admission.open);
	checkGroupRun(run);
	return admission;
}

/** The same for a voice room. */
async function admittedToRoom(socket: Socket, channelId: string, listenOnly: boolean, signal?: AbortSignal, staying = false): Promise<void> {
	await bringLocks();
	signal?.throwIfAborted();
	const lock = roomLockFor(channelId, pageOf(channelId, (userId) => showInRoom(channelId, userId)));
	const card = await channelLockOver(channelId, socket);
	signal?.throwIfAborted();
	const reply = await requestVoiceAdmission(socket, channelId, listenOnly, ensureChannelMembership, signal, undefined, staying, card);
	signal?.throwIfAborted();
	await lock.with(reply.with);
	signal?.throwIfAborted();
}

/** Synchronous local revocation. Network cleanup must not own local state
 * after an await; a newly admitted call may already exist by then. */
export function revokeGroupCall(channelId: string): void {
	outgoingRingDeadline.clear(`group:${channelId}`);
	cancelChannelScreenShare(channelId);
	const run = groupCallRun?.channelId === channelId ? groupCallRun : null;
	const tookWindow = get(activeGroupCall)?.id === channelId; // not yet while the microphone or the server is still being asked
	const ownsView = tookWindow || get(outgoingCall)?.channelId === channelId;
	if (run) {
		groupCallRun = null;
		run.socket.off('disconnect', run.disconnected);
		run.controller.abort();
		run.rejectReady(new DOMException('Group call ended', 'AbortError'));
		endChannelLock(channelId);
	}
	const peers = new Set(callSessionManager.get(channelId)?.participants.map(p => p.userId) ?? []);
	for (const state of peerConnections.values()) if (state.channelId === channelId) peers.add(state.targetId);
	for (const [key, state] of peerConnections) {
		if (state.channelId === channelId || (ownsView && state.type !== 'call' && !state.channelId && peers.has(state.targetId))) cleanupPeerConnection(key);
	}
	callSessionManager.unregister(channelId);
	detachSessionAudioChain(channelId);
	void disconnectWabidbChannel(channelId);
	if (getLivekitChannelId() === channelId) void disconnectLivekitSfu();
	if (get(incomingCall)?.channelId === channelId) incomingCall.set(null);
	if (!run && !ownsView) return;
	if (ownsView) {
		activeGroupCall.set(null);
		if (get(activeCallSessionId) === groupCallSessionKey(channelId)) activeCallSessionId.set(null);
		if (get(outgoingCall)?.channelId === channelId) outgoingCall.set(null);
		groupCallRingingTargets.set([]);
	}
	for (const track of run?.cameraTracks ?? []) { get(localStream)?.removeTrack(track); track.stop(); }
	isVideoOff.set(!get(localStream)?.getVideoTracks().some(track => track.readyState === 'live'));
	const otherConsumers = Boolean(activeVoiceChannelId || get(listeningVoiceChannels).length || pendingVoiceJoins.size ||
		get(activeCallSessionId) || callSessionManager.list().length);
	if (!otherConsumers) {
		get(localStream)?.getTracks().forEach(track => track.stop());
		localStream.set(null);
		clearActiveAudioCaptureSession(); // disposes even a late getUserMedia result
		stopLocalSpeakingMonitor(); stopPerformanceGuard();
		isLocalSpeaking.set(false);
		isInCall.set(false); callMode.set(null); channelCallPanelOpen.set(false);
		connectionState.set('idle'); stopCallDiagnosticsPolling('idle');
	} else if (!get(activeCallSessionId)) {
		callMode.set('channel');
		isInCall.set(Boolean(activeVoiceChannelId || get(listeningVoiceChannels).length || callSessionManager.list().length));
		connectionState.set(callSessionManager.list().some(s => s.lifecycle === 'connected') ? 'connected' : 'connecting');
		if (tookWindow) giveWindowBack();
	}
	syncSpatialAudioGraph();
	if (!get(activeCallSessionId)) giveMicrophoneBack();
	void syncLocalAudioState();
}

groupMembership.onRevoked(({ channelId }) => revokeGroupCall(channelId));
groupMembership.onContextChanged(() => {
	const id = groupCallRun?.channelId ?? get(activeGroupCall)?.id;
	if (id) revokeGroupCall(id);
});

function retireChannelMedia(channelId: string, notifyServer = false): void {
	cancelChannelScreenShare(channelId);
	for (const [key, peer] of peerConnections) if (peer.channelId === channelId) cleanupPeerConnection(key);
	// Synchronous local retirement before rebuilding on another socket. Do NOT
	// send a delayed account-level REST leave across a transient disconnect.
	void disconnectWabidbChannel(channelId, { notifyServer });
	if (getLivekitChannelId() === channelId) void disconnectLivekitSfu({ preserveCallState: true });
	callSessionManager.markReconnecting(channelId);
}

function suspendGroupCall(socket: Socket): void {
	const run = groupCallRun;
	if (!run || run.socket !== socket || run.suspended) return;
	if (!run.established) { revokeGroupCall(run.channelId); return; }
	run.suspended = true;
	run.controller.abort();
	run.rejectReady(new DOMException('Call connection interrupted', 'AbortError'));
	socket.off('disconnect', run.disconnected);
	channelLockWaits(run.channelId);
	retireChannelMedia(run.channelId);
	connectionState.set('reconnecting');
}

async function resumeGroupCall(socket: Socket): Promise<void> {
	const previous = groupCallRun;
	if (!previous?.suspended || !socket.connected || !groupMembership.ready()) return;
	if (!previous.access() || groupMembership.revision(previous.channelId) !== previous.membershipRevision) {
		revokeGroupCall(previous.channelId);
		callOfflineNotice.set('Group membership changed while disconnected. Join the call again.');
		return;
	}
	let prepared!: () => void, rejectReady!: (error: unknown) => void;
	const ready = new Promise<void>((resolve, reject) => { prepared = resolve; rejectReady = reject; });
	void ready.catch(() => {});
	// Fresh identity: mutating the old owner's socket would authorize its late
	// awaits against the new connection. Camera/mute/focus are retained intent.
	const run: GroupCallRun = {
		...previous, socket, socketId: socket.id, controller: new AbortController(),
		access: captureGroupAccess(previous.channelId), suspended: false,
		leftAt: new Map(), // a late sound of somebody who left came over the old connection
		ready, prepared, rejectReady, entering: undefined,
		disconnected: () => suspendGroupCall(socket)
	};
	groupCallRun = run;
	socket.on('disconnect', run.disconnected);
	run.entering = (async () => {
		await admitted(run, (card) => requestGroupCallReadmission(socket, run.channelId, run.membershipRevision, card, ensureChannelMembership, run.controller.signal));
		await ensureLocalAudioStream();
		checkGroupRun(run);
		// Nobody said who left meanwhile. Whoever is still here answers when the new connection asks.
		callSessionManager.setParticipants(run.channelId, []);
		run.prepared();
		await enterEstablishedGroupCall(run.channelId, run.name, run.localName,
			{ playJoinSound: false, socket, run });
		checkGroupRun(run);
		wabidbSayWhatIsOff(run.channelId);
		callOfflineNotice.set(null);
	})();
	run.operation = run.entering.then(() => {
		checkGroupRun(run);
		const stream = get(localStream);
		if (!stream) throw new Error('Microphone capture ended during reconnect');
		return stream;
	});
	void run.operation.catch(() => {});
	try { await run.entering; }
	catch (error) {
		run.rejectReady(error);
		if (groupCallRun !== run || run.suspended) return;
		if (socket.connected && socket.id === run.socketId && run.access()) socket.emit('group-call-leave', { channelId: run.channelId });
		revokeGroupCall(run.channelId);
		callOfflineNotice.set(error instanceof Error ? error.message : 'Group call could not reconnect');
	}
}

registerCallSocketOwner({
	disconnected: socket => { suspendDirectRelay(socket); suspendGroupCall(socket); suspendVoiceCalls(socket); },
	initialized: async socket => { sayWhatIsOver(socket); repeatDirectWords(socket); resumeDirectRelay(socket); await Promise.all([resumeGroupCall(socket), resumeVoiceCalls(socket)]); }
});

// Here and not where the page starts: it would bring half of the app to the sign-in page.
installCallBackgroundSupport();

initLivekitDeps({
	shouldSendAudioToChannel,
	syncSpatialAudioGraph: () => syncSpatialAudioGraph(),
	voiceParticipantLabels
});
initScreenShareDeps({
	peerConnections,
	cleanupPeerConnection,
	createPeerConnection,
	addTrackWithOptimizations,
	captureScope: captureCallMediaScope,
	receiveScope: captureIncomingMediaScope,
	directAllowed: directConnectionsAllowed,
	syncSpatialAudioGraph: () => syncSpatialAudioGraph(),
	sayItIsOver
});

export function captureCallMediaScope(): CallMediaScope | null {
	const run = groupCallRun;
	if (get(activeGroupCall)) {
		if (!run || !run.established || !groupRunCurrent(run)) return null;
		return { channelId: run.channelId, current: () => groupRunCurrent(run) };
	}
	const direct = get(activeCallSessionId);
	if (direct?.startsWith('direct:')) return {
		peerUserId: direct.slice('direct:'.length),
		current: () => get(activeCallSessionId) === direct && !get(activeGroupCall)
	};
	const channel = activeVoiceChannelId;
	return channel ? { channelId: channel, current: () => activeVoiceChannelId === channel && !get(activeCallSessionId) } : null;
}

export function captureIncomingMediaScope(channelId: string | undefined, peerId: string): CallMediaScope | null {
	if (channelId && groupMembership.tracks(channelId)) {
		const run = groupCallRun;
		if (!run || run.channelId !== channelId || !groupRunCurrent(run)) return null;
		return { channelId, current: () => groupRunCurrent(run) };
	}
	if (channelId) return get(listeningVoiceChannels).includes(channelId)
		? { channelId, current: () => get(listeningVoiceChannels).includes(channelId) } : null;
	const direct = directCallSessionKey(peerId);
	return get(activeCallSessionId) === direct
		? { peerUserId: peerId, current: () => get(activeCallSessionId) === direct } : null;
}
configureLivekitTokenRefresh(async (channelId, displayName) => {
	if (get(activeVoiceChannel)?.id !== channelId) return;
	if (getLivekitRoom() && getLivekitChannelId() === channelId) {
		await disconnectLivekitSfu({ preserveCallState: true });
	}
	await connectLivekitSfu(channelId, displayName);
});

function startPerformanceGuard(): void {
	if (typeof window === 'undefined') return;
	if (performanceGuardInterval !== null) return;

	let lastSampleAt = performance.now();
	performanceGuardInterval = window.setInterval(() => {
		const selectedMode = getStoredAudioProcessingMode();
		if (selectedMode !== 'auto') {
			performanceLagStrikeCount = 0;
			return;
		}

		const sessionMode = getActiveAudioCaptureSession()?.mode;
		if (sessionMode !== 'rnn') {
			performanceLagStrikeCount = 0;
			return;
		}

		const now = performance.now();
		const lag = now - lastSampleAt - PERFORMANCE_GUARD_SAMPLE_MS;
		lastSampleAt = now;

		if (lag > PERFORMANCE_GUARD_LAG_THRESHOLD_MS) {
			performanceLagStrikeCount += 1;
		} else {
			performanceLagStrikeCount = Math.max(0, performanceLagStrikeCount - 1);
		}

		if (performanceLagStrikeCount >= PERFORMANCE_GUARD_REQUIRED_STRIKES && !performanceFallbackApplied) {
			performanceFallbackApplied = true;
			runtimeAudioModeOverride = 'dsp';
			(globalThis as { __runtimeAudioModeOverride?: 'dsp' }).__runtimeAudioModeOverride = 'dsp';
			void applyCurrentAudioProcessingToLocalTrack().then(() => {
				if (getActiveAudioCaptureSession()?.mode === 'dsp') pushVoiceChannelNotice('Auto audio fallback: switched to DSP for performance');
			});
		}
	}, PERFORMANCE_GUARD_SAMPLE_MS);
}

function stopPerformanceGuard(): void {
	if (performanceGuardInterval !== null) {
		clearInterval(performanceGuardInterval);
		performanceGuardInterval = null;
	}
	performanceLagStrikeCount = 0;
	performanceFallbackApplied = false;
}

export function clearAudioPerformanceFallbackOverride(): void {
	runtimeAudioModeOverride = null;
	delete (globalThis as { __runtimeAudioModeOverride?: 'dsp' }).__runtimeAudioModeOverride;
	performanceFallbackApplied = false;
	audioProcessingRuntimeStatus.update(state => ({
		...state,
		fallbackActive: false,
		reason: null
	}));
}



// ============================================================================
// ICE Candidate Queue Management
// ============================================================================

function queueIceCandidate(key: string, candidate: RTCIceCandidateInit): void {
	queuePendingIceCandidate(peerConnections, key, candidate);
}

async function flushIceCandidateQueue(key: string): Promise<void> {
	await flushQueuedIceCandidates(peerConnections, key);
}

// ============================================================================
// Peer Connection Management
// ============================================================================

const serverOf = (socket: Socket) => (socket.io as unknown as { uri?: string } | undefined)?.uri;

/** The app makes a new socket at each reconnect: this is the one to the same server that works now. In between it has none at all, `null`. */
function liveSocket(socket: Socket): Socket;
function liveSocket(socket: Socket | null): Socket | null;
function liveSocket(socket: Socket | null): Socket | null {
	if (socket?.connected) return socket;
	const now = getSocket();
	return now?.connected && (!socket || serverOf(now) === serverOf(socket)) ? now : socket;
}

/**
 * That a direct call is over, or the screen shown in it, said while nothing was connected. The next connection says it, when the
 * same person is signed in to the same server. `realm` is both (groupMembership).
 */
let endsUnsaid: { event: string; data: object; realm: string | null; at: number }[] = [];
const END_UNSAID_MS = 60_000;

function sayItIsOver(socket: Socket | null, event: 'call-cancel' | 'call-end' | 'stop-screen-share', data: object): void {
	const out = liveSocket(socket);
	if (out?.connected) out.emit(event, data);
	else endsUnsaid.push({ event, data, realm: groupMembership.realm(), at: Date.now() });
}

function sayWhatIsOver(socket: Socket): void {
	const waiting = endsUnsaid, here = groupMembership.realm();
	endsUnsaid = [];
	for (const { event, data, realm, at } of waiting) {
		if (realm && realm === here && Date.now() - at < END_UNSAID_MS) socket.emit(event, data);
	}
}

function stopNegotiating(state: PeerConnectionState): void {
	state.close?.();
	clearTimeout(state.answerTimer);
	clearTimeout(state.recoveryTimer);
}

function createPeerConnection(
	targetId: string,
	username: string,
	type: PeerConnectionState['type'],
	socket: Socket,
	metadata: Pick<PeerConnectionState, 'channelId' | 'mediaRequestId'> = {}
): RTCPeerConnection {
	const key = getConnectionKey(targetId, keyTypeFromPCType(type));

	// Close existing connection of same type if any (prevents duplicates)
	const existing = peerConnections.get(key);
	if (existing) {
		console.log(`[WebRTC] Closing existing peer connection for ${key}`);
		peerConnections.delete(key);
		stopNegotiating(existing);
		forgetTroubles(existing);
		releasePeerMicrophones(existing.pc);
		releasePeerAudioReceivers(existing.pc);
		existing.pc.close();
	}

	requirePeerConnection();
	const pc = new RTCPeerConnection(getRTCConfig());

	const state: PeerConnectionState = {
		...metadata,
		hearsYou: type === 'call' && metadata.channelId ? serverWay(metadata.channelId)?.hears(targetId) ?? false : undefined,
		viewSessionId: metadata.channelId ?? directCallSessionKey(targetId),
		pc,
		type,
		targetId,
		username,
		lifecycleState: 'signaling',
		iceCandidateQueue: [],
		hasRemoteDescription: false
	};

	watchClosing(state);
	peerConnections.set(key, state);
	if (type === 'call') showWay(targetId); // the new one does not stand yet
	// Drain ICE candidates that arrived before this PC existed (trickle race).
	flushOrphanIceCandidates(peerConnections, key);
	/** How the call does. A shared screen has a connection of its own beside it, which says nothing about the call. */
	const callIs = (now: ConnectionLifecycleState) => {
		if (type !== 'call') return;
		connectionState.set(now);
		callConnectionDiagnostics.update((current) => ({ ...current, connectionState: now }));
	};
	if (type === 'call') {
		connectionState.set('signaling');
		startCallDiagnosticsPolling(() => [...peerConnections.values()].filter((state) => state.type === 'call'), {
			screenOf: ({ targetId, channelId }) => {
				const share = peerConnections.get(getConnectionKey(targetId, 'screen-out'));
				return share?.channelId === channelId ? share?.pc : undefined;
			},
			getsPictures: ({ targetId, remoteCamera, remoteHeldBack }) => (remoteCamera === true && !remoteHeldBack?.includes('camera'))
				|| (peerConnections.has(getConnectionKey(targetId, 'screen-in')) && !remoteHeldBack?.includes('screen')),
			throughServer: (state, comesStraight) => {
				if (!state.channelId) return null;
				const server = serverWay(state.channelId);
				state.hearsYou = server?.hears(state.targetId) ?? false;
				state.cutOff = comesStraight && server?.silent(state.targetId);
				gateVoice(state);
				return server && { weak: server.weak, weakThere: server.needsThin(state.targetId) };
			},
			inTurn: (state, work) => workOn(getConnectionKey(state.targetId, 'call'), state, work),
			say: (state, more) => sayWhatIsHeldBack(state, socket, more)
		});
	}

	// Connection state change handler
	pc.onconnectionstatechange = () => {
		if (peerConnections.get(key) !== state) return;
		console.log(`[WebRTC] Connection state for ${key}: ${pc.connectionState}`);
		if (type === 'call') showWay(targetId);

		switch (pc.connectionState) {
			case 'connected':
				state.lifecycleState = 'connected';
				clearTimeout(state.recoveryTimer);
				state.recoveryTimer = undefined;
				callIs('connected');
				if (state.type === 'call' && state.channelId && !transportSwitchInFlight && callSessionManager.get(state.channelId)?.transport !== 'wabidb') {
					callSessionManager.markConnected(state.channelId, 'p2p');
				}
				if (state.type === 'call' && !state.channelId && get(activeCallSessionId) === directCallSessionKey(state.targetId)) {
					// A direct-first call that fell back to the relay keeps the
					// relay label whatever a late event from the old attempt says.
					const fellBack = directRoutes.planFor(state.targetId)?.primary === 'p2p' &&
						directRoutes.routeFor(state.targetId) === 'wabidb';
					if (!fellBack) callSessionManager.markConnected(directCallSessionKey(state.targetId), 'p2p');
					directRoutes.directConnected(state.targetId);
				}
				break;
			case 'disconnected':
				state.lifecycleState = 'disconnected';
				callIs('disconnected');
				if (state.type === 'call' && !state.channelId) directRoutes.directDisconnected(state.targetId);
				recoverConnection(key, state, socket);
				break;
			case 'failed':
				state.lifecycleState = 'failed';
				callIs('failed');
				if (state.type === 'call' && !state.channelId) directRoutes.directFailed(state.targetId);
				if (state.type === 'call') recoverConnection(key, state, socket); else giveUpScreen(key, state);
				break;
			case 'closed':
				cleanupPeerConnection(key);
				break;
		}
	};

	// ICE connection state (more granular)
	pc.oniceconnectionstatechange = () => {
		if (peerConnections.get(key) !== state) return;
		console.log(`[WebRTC] ICE connection state for ${key}: ${pc.iceConnectionState}`);

		if (pc.iceConnectionState === 'checking') {
			state.lifecycleState = 'connecting';
			callIs('connecting');
		}
	};

	// ICE candidate handler
	pc.onicecandidate = (event) => {
		const out = state.channelId ? socket : liveSocket(socket);
		if (peerConnections.get(key) !== state || !out.connected ||
			(state.channelId && !groupMembership.acceptsContent(state.channelId))) return;
		if (event.candidate) {
			const eventName = type === 'call' ? 'call-ice-candidate' : 'webrtc-ice-candidate';
			out.emit(eventName, {
				candidate: event.candidate,
				targetId,
				channelId: state.channelId,
				membershipRevision: state.channelId ? groupMembership.revision(state.channelId) : undefined,
				requestId: state.mediaRequestId
			});
		}
	};

	// Track handler
	pc.ontrack = (event) => {
		if (peerConnections.get(key) !== state) return;
		if (type === 'call') registerPeerAudioReceiver(pc, state.channelId ?? directCallSessionKey(targetId), targetId, event.track);
		console.log(`[WebRTC] Received track from ${key}:`, event.track.kind);

		const stream = event.streams[0];
		if (!stream) {
			console.warn(`[WebRTC] No stream in ontrack event`);
			return;
		}

		// Handle track ended
		event.track.onended = () => {
			if (peerConnections.get(key) !== state) return;
			console.log(`[WebRTC] Track ended from ${key}:`, event.track.kind);
			handleRemoteTrackEnded(targetId, key, event.track, type);
		};

		// Handle track muted/unmuted for UI sync
		event.track.onmute = () => {
			if (peerConnections.get(key) !== state) return;
			console.log(`[WebRTC] Track muted from ${key}:`, event.track.kind);
			updateRemoteTrackState(targetId, event.track, type);
		};

		event.track.onunmute = () => {
			if (peerConnections.get(key) !== state) return;
			console.log(`[WebRTC] Track unmuted from ${key}:`, event.track.kind);
			updateRemoteTrackState(targetId, event.track, type);
		};

		if (type === 'call') {
			// An older app adds another lane each time its camera goes on; the earlier ones stay empty.
			if (event.track.kind === 'video') for (const earlier of stream.getVideoTracks()) if (earlier !== event.track) stream.removeTrack(earlier);
			addRemoteCallStream(targetId, username, stream);
		} else if (type === 'screen-share-inbound') {
			addRemoteScreenShare(targetId, username, stream, state.channelId);
		}
	};

	return pc;
}

async function addTrackWithOptimizations(pc: RTCPeerConnection, track: MediaStreamTrack, stream: MediaStream): Promise<void> {
	const isScreenShareTrack = stream === get(localScreenStream);
	await addOptimizedTrack(pc, track, stream, isScreenShareTrack ? 'screen-share' : 'camera');
}

function cameraBelongsToPeer(channelId: string | undefined, peerId: string): boolean {
	// An accepted group's initial offer can arrive while its relay preparation
	// is still finishing. Capture was already authorized, but UI controls stay
	// disabled until establishment; do not suppress that initial camera track.
	if (channelId && groupCallRun?.channelId === channelId) {
		return !get(isVideoOff) && get(activeGroupCall)?.id === channelId && groupRunCurrent(groupCallRun);
	}
	const scope = captureCallMediaScope();
	return !get(isVideoOff) && !!scope?.current() &&
		(channelId ? scope.channelId === channelId : scope.peerUserId === peerId);
}

function shouldTransmitToChannel(channelId?: string): boolean {
	if (!channelId) return true;
	if (!groupMembership.acceptsContent(channelId)) return false;
	// To every room this person hears.
	if (get(voiceTransmitMode) === 'all-listening' && get(listeningVoiceChannels).includes(channelId)) return true;
	// While a DM/group call is active, the primary voice channel becomes
	// listen-only (TeamSpeak style): audio goes to the call, not the channel.
	if (get(activeCallSessionId)) {
		return get(activeGroupCall)?.id === channelId;
	}
	if (activeVoiceChannelId === channelId) return true;
	return get(activeGroupCall)?.id === channelId;
}

export function shouldSendAudioToChannel(channelId?: string): boolean {
	// Mute gates the mic. Deafen does NOT (Discord semantics): toggleDeafen
	// already force-mutes on deafen, but a user who unmutes while still
	// deafened keeps transmitting — deafen only gates THEIR output, which for
	// the relay is handled by the shared graph's output mute.
	if (get(isMuted)) {
		return false;
	}
	// Muted in the voice room and not muted in the call taken from it.
	if (channelId && keptRoomMute()?.muted && get(activeGroupCall)?.id !== channelId) return false;
	return shouldTransmitToChannel(channelId);
}

/**
 * Whether the own voice stays off this connection. In a group each voice goes through the server, and straight as well only to
 * somebody who does not hear it there: on a weak line the second copies made all of them seconds late. Whoever has lost the
 * way through the server cannot say so. But their voice comes straight again, and nothing of theirs that way.
 */
function voiceRests({ channelId, targetId, remoteHearsYou, cutOff }: PeerConnectionState): boolean {
	const server = channelId ? serverWay(channelId) : null;
	if (!server) return false; // silence goes out as well then: that is how the others notice
	if (!shouldSendAudioToChannel(channelId)) return true; // silence takes room
	if (!server.speaks) return false;
	return remoteHearsYou === undefined ? server.thin && server.has(targetId) : remoteHearsYou && !cutOff; // an older app does not say
}

function gateVoice(state: PeerConnectionState): void {
	gatePeerMicrophone(state.pc, shouldSendAudioToChannel(state.channelId));
	restPeerMicrophone(state.pc, voiceRests(state));
}

async function syncLocalAudioState(): Promise<void> {
	const stream = get(localStream);
	if (stream) {
		applyLocalTrackPreferences(stream);
	}

	const tasks: Promise<unknown>[] = [];
	// Apply the relay's synchronous emission gate before awaiting ANY peer
	// operation. Outbound-only mute deliberately leaves local tracks live.
	setGraphOutputMuted(get(isDeafened));
	tasks.push(syncWabidbCapture((channelId) => shouldSendAudioToChannel(channelId)));

	if (getLivekitRoom() && get(sfuMediaActive)) {
		tasks.push(
			getLivekitRoom()!.localParticipant
				.setMicrophoneEnabled(shouldSendAudioToChannel(getLivekitChannelId() || undefined))
				.catch(() => undefined)
		);
	}

	for (const state of peerConnections.values()) if (state.type === 'call') gateVoice(state);

	if (tasks.length > 0) {
		await Promise.allSettled(tasks);
	}

}

/** In a voice room, or only listening to one: that goes on when a call taken from it is over. */
const inVoiceRoom = (): boolean => Boolean(activeVoiceChannelId || get(listeningVoiceChannels).length);

/** A direct or group call starts with the microphone on. A voice room it is taken from hears nothing of it. */
function giveMicrophoneToCall(): void {
	if (inVoiceRoom() && !keptRoomMute()) keepRoomMute({ muted: get(isMuted), byRoom: isMutedByRoom() });
	setMutedByRoom(false);
	isMuted.set(false);
	emitVoiceSelfState();
	void syncLocalAudioState();
}

/** The call is over: the voice room it was taken from has the microphone again, with the mute of before. */
function giveMicrophoneBack(): void {
	forgetCameraWish();
	const kept = keptRoomMute();
	keepRoomMute(null);
	if (!inVoiceRoom()) return;
	if (kept) {
		setMutedByRoom(kept.byRoom);
		// Deafened during the call: that lasts, and so does the mute that comes with it.
		isMuted.set(kept.muted || (get(isDeafened) && get(isMuted)));
	}
	if (microphoneBlockedReason()) isMuted.set(true); // staff muted this person there meanwhile
	emitVoiceSelfState();
	void syncLocalAudioState();
}

/** How long an answer may take before the offer is sent again, and how often that is tried. */
const ANSWER_WAIT_MS = 6000;
const OFFER_REPEATS = 2;
/** A lost connection often comes back by itself; after this another way is looked for, and again after each pause. */
const RECOVERY_DELAY_MS = 1500;
const RECOVERY_PAUSE_MS = 5000;
const RECOVERY_TRIES = 8;

/** In turn with everything else about this person, and only as long as this connection is open. */
function workOn(key: string, state: PeerConnectionState, work: () => Promise<void>): Promise<void> {
	return callSignals.run(key, async () => {
		if (peerConnections.get(key) === state) await whileOpen(state, work);
	}).catch(error => { if (peerConnections.get(key) === state) throw error; }); // closed meanwhile: nothing is left to do
}

/**
 * Tell the other side what this one sends now, in the way it understands. `offer` asks for a new
 * agreement even when the camera needs none. Runs inside `callSignals`.
 */
async function tellPeer(
	key: string, state: PeerConnectionState, usual: Socket,
	options: { offer?: boolean; again?: boolean; iceRestart?: boolean } = {}, repeats = OFFER_REPEATS
): Promise<void> {
	const socket = state.channelId ? usual : liveSocket(usual);
	const access = state.channelId ? captureGroupAccess(state.channelId) : () => true;
	const current = () => peerConnections.get(key) === state && access();
	if (!current()) return;
	if (!socket.connected) { state.offerWaiting ||= Boolean(options.offer); return; } // repeatDirectWords says it after the reconnect
	const wantsOffer = Boolean(options.offer) || offerNeeded(state);
	let message: CallDescription | null;
	if (state.answersOffer || !wantsOffer) {
		// An older app understands no words; it finds this camera with its own next offer.
		if (!state.keepsConnection) state.tooMuchHere = false;
		if (!state.keepsConnection || (!wantsOffer && saidAll(state))) return;
		message = word(state, wantsOffer, options.iceRestart);
	} else message = await makeOffer(state, options);
	if (!message || !current()) return;
	const offer = await signed(state.channelId, state.targetId, 'call-offer', message);
	if (!current()) return;
	socket.emit('call-offer', { offer, targetId: state.targetId, channelId: state.channelId });
	if (repeats < 1 || !wantsOffer) return;
	clearTimeout(state.answerTimer);
	state.answerTimer = setTimeout(() => void workOn(key, state, async () => {
		if (current() && (state.answersOffer ? offerNeeded(state) : state.pc.signalingState === 'have-local-offer')) {
			await tellPeer(key, state, socket, { ...options, offer: true, again: true }, repeats - 1);
		}
	}).catch(error => console.warn('[WebRTC] Could not repeat the offer:', error)), ANSWER_WAIT_MS);
}

/** That this device records goes out with the next signed word, where nothing else would say it (callLocks.ts). */
recordedHere.subscribe(() => {
	for (const [key, state] of peerConnections) {
		const socket = getSocket();
		if (!socket || state.type !== 'call' || (state.channelId && !channelLockOf(state.channelId))) continue;
		void workOn(key, state, async () => {
			state.saidCamera = undefined;
			await tellPeer(key, state, socket);
		}).catch(error => console.warn('[WebRTC] Could not say who records:', error));
	}
});

/** After an exchange: what changed meanwhile. Runs inside `callSignals`. */
async function tellWhatWaited(key: string, state: PeerConnectionState, socket: Socket): Promise<void> {
	const offer = state.offerWaiting === true;
	state.offerWaiting = false;
	await tellPeer(key, state, socket, { offer });
}

/** The connection to the server was gone for a moment: a message may have been lost with it. */
function repeatDirectWords(socket: Socket): void {
	for (const [key, state] of peerConnections) {
		if (state.type !== 'call' || state.channelId || !directCallCurrent(state.targetId)) continue;
		if (['disconnected', 'failed'].includes(state.pc.connectionState)) {
			// The network changed for both: look for a new way at once.
			void lookForNewPath(key, state, socket, () => true).catch(error => console.warn('[WebRTC] Could not look for another way:', error));
			continue;
		}
		void workOn(key, state, async () => {
			state.saidCamera = undefined;
			if (state.pc.signalingState === 'have-local-offer') await tellPeer(key, state, socket, { offer: true, again: true });
			else await tellWhatWaited(key, state, socket);
		}).catch(error => console.warn('[WebRTC] Could not repeat the offer:', error));
	}
}

/**
 * Nobody looks for another way for a shared screen, and one that has failed does not come back. Without this its last picture
 * would stay for the rest of the call, and the person who shares it would not know.
 */
function giveUpScreen(key: string, state: PeerConnectionState): void {
	if (state.type === 'screen-share-inbound' || state.channelId) cleanupPeerConnection(key); // in a group the others may still see the own one
	else screenShareLostItsWay();
}

/** The network changed under a running call: look for another way to the same person. */
function recoverConnection(key: string, state: PeerConnectionState, socket: Socket): void {
	if (state.type !== 'call' || state.recoveryTimer !== undefined) return;
	let tries = 0;
	const lost = () => peerConnections.get(key) === state && ['disconnected', 'failed'].includes(state.pc.connectionState);
	const attempt = () => {
		state.recoveryTimer = undefined;
		if (!lost() || ++tries > RECOVERY_TRIES) return;
		void lookForNewPath(key, state, socket, lost).catch(error => console.warn('[WebRTC] Could not look for another way:', error));
		state.recoveryTimer = setTimeout(attempt, RECOVERY_PAUSE_MS);
	};
	// The side that cannot offer waits a little longer: often the other one has seen it too.
	state.recoveryTimer = setTimeout(attempt, RECOVERY_DELAY_MS + (state.answersOffer ? 1000 : 0));
}

async function lookForNewPath(key: string, state: PeerConnectionState, socket: Socket, wanted: () => boolean): Promise<void> {
	await prefetchTurnCredentials().catch(() => undefined);
	await workOn(key, state, async () => {
		if (!wanted()) return;
		// The relay password of a long call may have ended meanwhile.
		try { state.pc.setConfiguration(getRTCConfig()); } catch (error) { console.warn('[WebRTC] Kept the earlier relay settings:', error); }
		await tellPeer(key, state, socket, { offer: true, again: true, iceRestart: true }, 0);
	});
}

/** Bring one connection in line with the camera of this call, and tell the other side. */
async function applyCamera(key: string, socket: Socket | undefined, wanted: () => boolean, camera: MediaStreamTrack | null, stream: MediaStream): Promise<void> {
	await callSignals.run(key, async () => {
		const state = peerConnections.get(key); // the connection of now: it may have been replaced meanwhile
		if (!state || !wanted()) return;
		await whileOpen(state, async () => {
			const turns = camera !== null && state.pc.getSenders().some(({ track }) => track?.kind === 'video');
			await putCamera(state, camera, stream);
			// An older app that answered the call builds its connection anew for each offer, and only then
			// does its own camera show again after it was off. So it gets one each time, but not for another camera in place of this one.
			const older = !state.answersOffer && !state.keepsConnection && camera !== null && !turns;
			if (socket) await tellPeer(key, state, socket, { offer: older });
		}).catch(error => {
			// Closed meanwhile, for example because the call moves to the server: that takes the camera along.
			if (peerConnections.get(key) === state) throw error;
		});
	});
}

async function putCamera(state: PeerConnectionState, camera: MediaStreamTrack | null, stream: MediaStream): Promise<void> {
	if (camera) camera.contentHint = 'motion';
	await setPeerCamera(state, camera, stream);
	const sender = camera && state.pc.getSenders().find(sender => sender.track === camera);
	if (sender) await optimizeSender(sender, state.pc, 'video');
}

function cleanupPeerConnection(key: string): void {
	const state = peerConnections.get(key);
	if (!state) return;

	console.log(`[WebRTC] Cleaning up peer connection for ${key}`);
	peerConnections.delete(key); // close events must not recursively remove a replacement
	stopNegotiating(state);
	forgetTroubles(state);
	releasePeerMicrophones(state.pc);
	releasePeerAudioReceivers(state.pc);

	try {
		state.pc.close();
	} catch (e) {
		// Ignore close errors
	}

	dropOrphanIceCandidates(key);

	// Only clean the relevant store based on connection type
	if (state.type === 'call') {
		const videoTimerKey = `${state.targetId}:video`;
		const pendingVideoTimer = remoteVideoMuteDebounceTimers.get(videoTimerKey);
		if (pendingVideoTimer != null) {
			clearTimeout(pendingVideoTimer);
			remoteVideoMuteDebounceTimers.delete(videoTimerKey);
		}
		stopRemoteSpeakingMonitor(state.targetId);
		callParticipants.delete(state.targetId);
		activeCalls.update(calls => calls.filter(c => c.userId !== state.targetId));
	} else if (state.type === 'screen-share-inbound') { // ending the own share leaves theirs on screen
		screenShares.update(shares => shares.filter(s => s.userId !== state.targetId));
	}

	// Check if any connections remain
	if (peerConnections.size === 0) {
		connectionState.set('idle');
		stopCallDiagnosticsPolling('idle');
	}
  syncSpatialAudioGraph();
}

function rememberVoiceParticipantLabel(userId: string, username?: string | null): void {
	const trimmed = username?.trim();
	if (!trimmed) return;
	voiceParticipantLabels.set(userId, trimmed);
}



function finalizeLocalCallEndState(): void {
	endDirectRoute();
	if (groupCallRun) revokeGroupCall(groupCallRun.channelId);
	endChannelLocks();
	// Phase 2: full call teardown ends every session and audio chain.
	callSessionManager.leaveAll();
	detachAllSessionAudioChains();
	const stream = get(localStream);
	if (stream) {
		stream.getTracks().forEach(track => track.stop());
		localStream.set(null);
	}
	clearActiveAudioCaptureSession();

	const screenStream = get(localScreenStream);
	if (screenStream) {
		screenStream.getTracks().forEach(track => track.stop());
		localScreenStream.set(null);
	}

	isLocalSpeaking.set(false);

	isInCall.set(false);
	isSharing.set(false);
	keepRoomMute(null);
	isMuted.set(false);
	isDeafened.set(false);
	isVideoOff.set(false);
	channelCallPanelOpen.set(false);
	activeVoiceChannel.set(null);
	activeGroupCall.set(null);
	activeCallSessionId.set(null);
	groupCallRingingTargets.set([]);
	callMode.set(null);
	outgoingCall.set(null);
	incomingCall.set(null);
	clearAllRecordingPresence();

	const callKeys: string[] = [];
	peerConnections.forEach((state, key) => {
		if (state.type === 'call') {
			callKeys.push(key);
		}
	});
	callKeys.forEach(key => cleanupPeerConnection(key));
	endDirectScreens();

	activeCalls.set([]);
	screenShares.set([]);
	for (const timerId of remoteVideoMuteDebounceTimers.values()) {
		clearTimeout(timerId);
	}
	remoteVideoMuteDebounceTimers.clear();
	callParticipants.clear();
	voiceParticipantLabels.clear();
	activeVoiceChannelId = null;
	stopEndedScreenShare();
	listeningVoiceChannels.set([]);
	stopAllRemoteSpeakingMonitors();
	stopLocalSpeakingMonitor();
	stopPerformanceGuard();
	clearAudioPerformanceFallbackOverride();
	connectionState.set('idle');
	stopCallDiagnosticsPolling('idle');
	disposeSpatialAudioEngine();
	spatialFallbackNoticeShown = false;
	spatialAudioRuntimeStatus.update((state) => ({
		...state,
		active: false,
		effectiveMode: 'off',
		fallbackReason: null
	}));

	void disconnectLivekitSfu();
	void disconnectWabidbCall();
}

/** A screen shown in a direct call ends with that call, in both directions. */
function endDirectScreens(): void {
	stopEndedScreenShare();
	for (const [key, state] of [...peerConnections]) if (state.type !== 'call' && !state.channelId) cleanupPeerConnection(key);
}

/** A call begins. It has the camera for itself, as it has the microphone: a voice room it is taken from sees nothing more. Without a picture the camera goes off. */
function giveCameraToCall(isVideoCall: boolean): void {
	wabidbStopVideoSource('camera');
	if (get(sfuMediaActive)) void getLivekitRoom()?.localParticipant.setCameraEnabled(false).catch(() => undefined);
	forgetCameraWish();
	const stream = get(localStream);
	if (!isVideoCall) for (const track of stream?.getVideoTracks() ?? []) { stream?.removeTrack(track); track.stop(); }
	isVideoOff.set(!isVideoCall);
}

/** The voice room a call was taken from keeps the microphone, not the camera of the call. */
const stopCallCamera = () => giveCameraToCall(false);

// Tears down only the DM/group call session, preserving the voice channels this
// person is in or listens to, so listen-only (TeamSpeak-style) voice survives the
// call. Falls back to a full teardown when no voice channel is running, keeping
// the legacy single-call behavior intact.
function teardownCallSessionOnly(): void {
	outgoingRingDeadline.clear();
	endDirectRoute();
	if (!inVoiceRoom()) {
		finalizeLocalCallEndState();
		return;
	}

	// The voice room keeps the microphone: the way of this call through the server must not.
	const peerId = directCallPeer();
	if (peerId) void disconnectWabidbChannel(peerId);
	stopCallCamera();

	// Phase 2: end only the DM/group sessions — a surviving connected voice
	// channel auto-inherits focus from the manager's handoff.
	for (const session of callSessionManager.list()) {
		if (session.kind === 'direct' || session.kind === 'group') {
			callSessionManager.unregister(session.id);
		}
	}

	const callKeys: string[] = [];
	peerConnections.forEach((state, key) => {
		if (state.type === 'call') {
			callKeys.push(key);
		}
	});
	callKeys.forEach((key) => cleanupPeerConnection(key));

	activeCalls.set([]);
	screenShares.update((shares) => shares.filter(({ channelId }) => channelId)); // what somebody shows in the room goes on
	for (const timerId of remoteVideoMuteDebounceTimers.values()) {
		clearTimeout(timerId);
	}
	remoteVideoMuteDebounceTimers.clear();
	callParticipants.clear();
	voiceParticipantLabels.clear();
	stopAllRemoteSpeakingMonitors();

	activeCallSessionId.set(null);
	activeGroupCall.set(null);
	endDirectScreens();
	outgoingCall.set(null);
	incomingCall.set(null);
	groupCallRingingTargets.set([]);

	if (peerConnections.size === 0) {
		connectionState.set('idle');
		stopCallDiagnosticsPolling('idle');
	}
	// A live SFU/wabidb voice transport survives the call teardown; reflect it.
	if (getLivekitRoom() || get(sfuMediaActive)) {
		connectionState.set('connected');
	}

	// Return to normal voice-channel mode. The local stream and transport stay
	// alive so listen-only voice keeps working, and transmit re-enables.
	callMode.set('channel');
	isInCall.set(true);
	giveWindowBack();
	syncSpatialAudioGraph();
	giveMicrophoneBack();
}

// ============================================================================
// Remote Stream/Track Handlers
// ============================================================================

let toldPictureOffAt = -Infinity;

/**
 * This side's line is too weak for a picture, or carries it again: both people see why. In a group the picture still goes
 * through the server, and only that way knows how it arrives.
 */
function sayWhatIsHeldBack(state: PeerConnectionState, socket: Socket, more: boolean): void {
	const key = getConnectionKey(state.targetId, 'call'), held = state.heldBack ?? [];
	if (peerConnections.get(key) !== state) return; // the call ended while the browser was at it
	if (!state.channelId) {
		tellTrouble(state, 'own:camera', held.includes('camera') ? 'off' : null);
		tellTrouble(state, 'own:screen', held.includes('screen') ? 'still' : null);
	}
	if (more && !state.channelId && Date.now() - toldPictureOffAt > 60_000) {
		toldPictureOffAt = Date.now();
		showToast(get(_)('calls.picture_off_own'), 'warning');
	}
	void workOn(key, state, () => tellPeer(key, state, socket)).catch(error => console.warn('[WebRTC] Could not say why the picture is off:', error));
}

/** The other side said its camera is off; the lane for its picture stays open. */
function remoteCameraOff(userId: string): boolean {
	return peerConnections.get(getConnectionKey(userId, 'call'))?.remoteCamera === false;
}

/**
 * After a description from the other side: show the picture, or take it away, and say why when its line is too weak for it.
 * In a group it comes through the server then, and that way says how it arrives. And the own voice goes this way as well, or not.
 */
function heed(userId: string): void {
	const state = peerConnections.get(getConnectionKey(userId, 'call')), said = state?.remoteCamera;
	if (!state) return;
	gateVoice(state);
	if (said === undefined) return; // an older app does not say
	const held = (one: PictureKind) => state.remoteHeldBack?.includes(one);
	if (!state.channelId) {
		tellTrouble(state, `${userId}:camera`, said && held('camera') ? 'off' : null);
		tellTrouble(state, `${userId}:screen`, held('screen') ? 'still' : null); // its last picture stays
	}
	activeCalls.update(calls => calls.map(call => call.userId === userId && call.isVideoEnabled !== said
		? { ...call, isVideoEnabled: said && call.stream.getVideoTracks().length > 0 } : call));
	showWay(userId);
}

/** Whether nothing of this person's picture comes straight: the way does not stand, or their line is too weak for a picture. */
const nothingStraight = (userId: string): boolean =>
	!directWayOpen(userId) || peerConnections.get(getConnectionKey(userId, 'call'))?.remoteHeldBack?.includes('camera') === true;

/** The way to this person's computer came up or broke, or carries no picture. In a group it comes through the server meanwhile. */
function showWay(userId: string): void {
	const isDown = nothingStraight(userId);
	activeCalls.update(calls => calls.map(call => call.userId === userId && call.isDown !== isDown ? { ...call, isDown } : call));
}

function addRemoteCallStream(userId: string, username: string, stream: MediaStream): void {
	rememberVoiceParticipantLabel(userId, username);
	activeCalls.update(calls => {
		const existingIndex = calls.findIndex(c => c.userId === userId);

		const videoTrack = stream.getVideoTracks()[0];
		const audioTrack = stream.getAudioTracks()[0];

		const newCall: Call = {
			userId,
			username: username || 'Unknown',
			stream,
			isDown: nothingStraight(userId),
			isVideoEnabled: videoTrack ? videoTrack.enabled && !remoteCameraOff(userId) : false,
			isAudioEnabled: Boolean(audioTrack),
			isSpeaking: false
		};

		if (existingIndex >= 0) {
			calls[existingIndex] = newCall;
			return [...calls];
		} else {
			return [...calls, newCall];
		}
	});

	callParticipants.add(userId);

	// Use the lower-overhead RMS monitor for remote speaking state.
	startRemoteSpeakingMonitor(userId, stream);
	syncSpatialAudioGraph();
}

function addRemoteScreenShare(userId: string, username: string, stream: MediaStream, channelId?: string): void {
	screenShares.update(shares => {
		const existingIndex = shares.findIndex(s => s.userId === userId);

		const newShare: ScreenShare = {
			userId,
			channelId,
			username: username || 'Unknown',
			stream
		};

		if (existingIndex >= 0) {
			shares[existingIndex] = newShare;
			return [...shares];
		} else {
			return [...shares, newShare];
		}
	});
	syncSpatialAudioGraph();
}

function handleRemoteTrackEnded(targetId: string, key: string, track: MediaStreamTrack, type: PeerConnectionState['type']): void {
	if (type === 'call') {
		if (track.kind === 'video') {
			const timerKey = `${targetId}:video`;
			const pendingTimer = remoteVideoMuteDebounceTimers.get(timerKey);
			if (pendingTimer != null) {
				clearTimeout(pendingTimer);
				remoteVideoMuteDebounceTimers.delete(timerKey);
			}
		}
		// Update call state to reflect ended track
		activeCalls.update(calls => {
			return calls.map(call => {
				if (call.userId === targetId) {
					if (track.kind === 'video') {
						return { ...call, isVideoEnabled: false };
					} else if (track.kind === 'audio') {
						return { ...call, isAudioEnabled: false };
					}
				}
				return call;
			});
		});
	} else if (type === 'screen-share-inbound') {
		// Screen share track ended - remove the share
		screenShares.update(shares => shares.filter(s => s.userId !== targetId));
		cleanupPeerConnection(key);
	}
	syncSpatialAudioGraph();
}

function updateRemoteTrackState(targetId: string, track: MediaStreamTrack, type: PeerConnectionState['type']): void {
	if (type !== 'call') return;
	const timerKey = `${targetId}:${track.kind}`;

	// Avoid transient network hiccups causing rapid video flicker.
	if (track.kind === 'video' && track.muted) {
		if (remoteVideoMuteDebounceTimers.has(timerKey)) return;
		const timeoutId = window.setTimeout(() => {
			remoteVideoMuteDebounceTimers.delete(timerKey);
			activeCalls.update(calls => calls.map(call =>
				call.userId === targetId ? { ...call, isVideoEnabled: !track.muted && track.enabled && !remoteCameraOff(targetId) } : call
			));
		}, 900);
		remoteVideoMuteDebounceTimers.set(timerKey, timeoutId);
		return;
	}
	if (track.kind === 'video') {
		const pendingTimer = remoteVideoMuteDebounceTimers.get(timerKey);
		if (pendingTimer != null) {
			clearTimeout(pendingTimer);
			remoteVideoMuteDebounceTimers.delete(timerKey);
		}
	}

	activeCalls.update(calls => {
		return calls.map(call => {
			if (call.userId === targetId) {
				if (track.kind === 'video') {
					return { ...call, isVideoEnabled: !track.muted && track.enabled && !remoteCameraOff(targetId) };
				} else if (track.kind === 'audio') {
					// In a group a voice that stops here may come through the server: that is no mute.
					return { ...call, isAudioEnabled: !track.muted || peerConnections.get(getConnectionKey(targetId, 'call'))?.remoteHearsYou !== undefined };
				}
			}
			return call;
		});
	});
	syncSpatialAudioGraph();
}

let voiceChannelNoticeId = 0;

function applyLocalTrackPreferences(stream: MediaStream): void {
	const muted = get(isMuted);
	const deafened = get(isDeafened);
	const videoOff = get(isVideoOff);
	const callMuteBehavior = getStoredCallMuteBehavior();

	const audioTrack = stream.getAudioTracks()[0];
	if (audioTrack) {
		audioTrack.enabled = callMuteBehavior === 'outbound-only' ? true : !(muted || deafened);
	}

	const videoTrack = stream.getVideoTracks()[0];
	if (videoTrack) {
		videoTrack.enabled = !videoOff;
	}
}

// WO-2b: exported so the wabidb video lane (imported dynamically to avoid a
// module cycle) can surface encoder/start failures as visible notices.
export function pushVoiceChannelNotice(text: string): void {
	voiceChannelNoticeId += 1;
	const id = voiceChannelNoticeId;
	voiceChannelNotice.set({ id, text });
	setTimeout(() => {
		if (get(voiceChannelNotice)?.id === id) {
			voiceChannelNotice.set(null);
		}
	}, 2400);
}

function disposeSpatialAudioEngine(): void {
	if (!spatialAudioEngine) return;
	spatialAudioEngine.dispose();
	spatialAudioEngine = null;
}

function syncSpatialAudioGraph(): void {
	const settings = getStoredSpatialAudioSettings();
	spatialAudioRuntimeStatus.update((state) => ({
		...state,
		requestedMode: settings.mode,
		warningMuted: settings.warningMuted,
		quickToggleVisible: settings.quickToggleVisible
	}));

	if (!get(isInCall) || !settings.enabled || get(isDeafened)) {
		disposeSpatialAudioEngine();
		callSpatialSeatMap.clear();
		shareSpatialSeatMap.clear();
		spatialSeatDebugState.set({
			entries: [],
			updatedAt: Date.now()
		});
		spatialAudioDiagnostics.update((diag) => ({
			...diag,
			callSources: 0,
			shareSources: 0,
			totalSources: 0,
			callSeatSlots: 0,
			shareSeatSlots: 0,
			lastUpdatedAt: Date.now(),
			syncCount: diag.syncCount + 1
		}));
		spatialAudioRuntimeStatus.update((state) => ({
			...state,
			active: false,
			effectiveMode: 'off',
			fallbackReason: null
		}));
		return;
	}

	const resolved = resolveSpatialRuntimeMode(settings.mode);
	if (resolved.effective === 'off') {
		disposeSpatialAudioEngine();
		callSpatialSeatMap.clear();
		shareSpatialSeatMap.clear();
		spatialSeatDebugState.set({
			entries: [],
			updatedAt: Date.now()
		});
		spatialAudioDiagnostics.update((diag) => ({
			...diag,
			callSources: 0,
			shareSources: 0,
			totalSources: 0,
			callSeatSlots: 0,
			shareSeatSlots: 0,
			lastUpdatedAt: Date.now(),
			syncCount: diag.syncCount + 1
		}));
		spatialAudioRuntimeStatus.update((state) => ({
			...state,
			active: false,
			effectiveMode: 'off',
			fallbackReason: resolved.reason
		}));
		return;
	}

	if (!spatialAudioEngine || spatialAudioEngine.getMode() !== resolved.effective) {
		disposeSpatialAudioEngine();
		try {
			spatialAudioEngine = new SpatialAudioEngine(resolved.effective, {
				masterStrength: settings.masterStrength,
				distanceScale: settings.distanceScale
			});
		} catch (error) {
			disposeSpatialAudioEngine();
			spatialAudioRuntimeStatus.update((state) => ({
				...state,
				active: false,
				effectiveMode: 'off',
				fallbackReason: 'unsupported'
			}));
			if (!settings.warningMuted && !spatialFallbackNoticeShown) {
				spatialFallbackNoticeShown = true;
				pushVoiceChannelNotice('Spatial audio unavailable on this device.');
			}
			return;
		}
	}

	spatialAudioEngine.setOptions({
		masterStrength: settings.masterStrength,
		distanceScale: settings.distanceScale
	});
	void spatialAudioEngine.resume().catch(() => undefined);

	const remoteCalls = get(activeCalls);
	const remoteShares = get(screenShares);
	const nextSourceIds = new Set<string>();
	const sortedCalls = sortByUserId(remoteCalls);
	const callSeatPlan = assignStableSeatOrder(sortedCalls.map((call) => call.userId), callSpatialSeatMap);
	const callsById = new Map(sortedCalls.map((call) => [call.userId, call]));
	const seatDebugEntries: Array<{
		sourceId: string;
		sourceType: 'call' | 'share';
		userId: string;
		username: string;
		seatIndex: number;
		slotCount: number;
		position: SpatialPosition;
		hasAudio: boolean;
		isSpeaking: boolean;
	}> = [];
	callSeatPlan.orderedIds.forEach((userId) => {
		const call = callsById.get(userId);
		if (!call) return;
		const seatIndex = callSpatialSeatMap.get(userId) ?? 0;
		const position = computeSpatialPosition(seatIndex, callSeatPlan.slotCount);
		const sourceId = `call:${call.userId}`;
		nextSourceIds.add(sourceId);
		spatialAudioEngine?.attachSource(sourceId, call.stream, position);
		seatDebugEntries.push({
			sourceId,
			sourceType: 'call',
			userId: call.userId,
			username: call.username,
			seatIndex,
			slotCount: callSeatPlan.slotCount,
			position,
			hasAudio: call.stream.getAudioTracks().length > 0,
			isSpeaking: call.isSpeaking
		});
	});

	const sortedShares = sortByUserId(remoteShares);
	const shareSeatPlan = assignStableSeatOrder(sortedShares.map((share) => share.userId), shareSpatialSeatMap);
	const sharesById = new Map(sortedShares.map((share) => [share.userId, share]));
	shareSeatPlan.orderedIds.forEach((userId) => {
		const share = sharesById.get(userId);
		if (!share) return;
		if (!share.stream.getAudioTracks().length) return;
		const seatIndex = shareSpatialSeatMap.get(userId) ?? 0;
		const position = computeSpatialPosition(seatIndex, shareSeatPlan.slotCount, true);
		const sourceId = `share:${share.userId}`;
		nextSourceIds.add(sourceId);
		spatialAudioEngine?.attachSource(sourceId, share.stream, position);
		seatDebugEntries.push({
			sourceId,
			sourceType: 'share',
			userId: share.userId,
			username: share.username,
			seatIndex,
			slotCount: shareSeatPlan.slotCount,
			position,
			hasAudio: share.stream.getAudioTracks().length > 0,
			isSpeaking: false
		});
	});
	for (const sourceId of spatialAudioEngine?.getSourceIds() || []) {
		if (!nextSourceIds.has(sourceId)) {
			spatialAudioEngine?.detachSource(sourceId);
		}
	}
	spatialAudioDiagnostics.update((diag) => ({
		...diag,
		callSources: sortedCalls.length,
		shareSources: sortedShares.filter((share) => share.stream.getAudioTracks().length > 0).length,
		totalSources: nextSourceIds.size,
		callSeatSlots: callSeatPlan.slotCount,
		shareSeatSlots: shareSeatPlan.slotCount,
		lastUpdatedAt: Date.now(),
		syncCount: diag.syncCount + 1
	}));
	spatialSeatDebugState.set({
		entries: seatDebugEntries,
		updatedAt: Date.now()
	});

	spatialAudioRuntimeStatus.update((state) => ({
		...state,
		active: true,
		effectiveMode: resolved.effective,
		fallbackReason: resolved.reason
	}));

	if (resolved.reason && !settings.warningMuted && !spatialFallbackNoticeShown) {
		spatialFallbackNoticeShown = true;
		pushVoiceChannelNotice(`Spatial audio fallback active (${resolved.reason.replace('_', ' ')})`);
	}
}

export function refreshSpatialAudioRuntime(): void {
	syncSpatialAudioGraph();
}

export function toggleSpatialAudioEnabled(): void {
	const current = getStoredSpatialAudioSettings();
	setSpatialAudioEnabled(!current.enabled);
	if (current.enabled) {
		spatialFallbackNoticeShown = false;
	}
	syncSpatialAudioGraph();
}

/**
 * Phase 3: set one user's seat on a call's spatial stage. Drives every audio
 * path at once — persists the personal layout, records it in the session
 * model, positions the wabidb relay's per-user chain, and (when the p2p
 * spatial engine is attached to this peer) updates `call:{userId}`.
 */
export function applySpatialSeat(
	sessionId: string,
	userId: string,
	position: { x: number; y: number; z: number }
): void {
	callSessionManager.setSpatialSeat(sessionId, userId, position);
	const session = callSessionManager.get(sessionId);
	if (session) saveSpatialSeats(sessionId, session.spatialSeats);
	setWabidbSpatialPosition(sessionId, userId, position);
	if (spatialAudioEngine) {
		spatialAudioEngine.updateSourcePosition(`call:${userId}`, position as SpatialPosition);
	}
}

/**
 * Phase 3 (review fix): apply a seat to the AUDIO PATHS ONLY — no session
 * store write, no persistence. Bulk applications (mount, roster changes,
 * spatial toggle) must use this: writing through applySpatialSeat there
 * would (a) freeze auto-circle layouts into persisted manual seats, and
 * (b) re-trigger the applying effect through store → prop → derived
 * identity chains (an infinite churn loop).
 */
export function applySpatialSeatToAudio(
	sessionId: string,
	userId: string,
	position: { x: number; y: number; z: number }
): void {
	setWabidbSpatialPosition(sessionId, userId, position);
	if (spatialAudioEngine) {
		spatialAudioEngine.updateSourcePosition(`call:${userId}`, position as SpatialPosition);
	}
}

export function clearSpatialSeat(sessionId: string, userId: string): void {
	callSessionManager.clearSpatialSeat(sessionId, userId);
	const session = callSessionManager.get(sessionId);
	if (session) saveSpatialSeats(sessionId, session.spatialSeats);
	// Back to the auto-circle: recompute the stable seat for this user.
	if (spatialAudioEngine) {
		syncSpatialAudioGraph();
	}
}

// ============================================================================
// Call Functions
// ============================================================================

async function ensureLocalAudioStream(): Promise<MediaStream> {
	const existing = get(localStream);
	if (existing?.getAudioTracks().some(track => track.readyState === 'live')) return existing;
	// Concurrent channel/call joins share the permission request. Leave and
	// device replacement invalidate it even before getUserMedia resolves.
	await prepareActiveAudioCaptureSession(session => {
		const stream = get(localStream) ?? new MediaStream();
		stream.getAudioTracks().forEach(track => { stream.removeTrack(track); track.stop(); });
		stream.addTrack(session.outputTrack);
		applyLocalTrackPreferences(stream);
		localStream.set(stream);
		startLocalSpeakingMonitor(stream);
	});
	const stream = get(localStream);
	if (!stream) throw new DOMException('Call ended during microphone setup', 'AbortError');
	void syncLocalAudioState();
	return stream;
}

const pendingVoiceJoins = new Map<string, { socket: Socket; controller: AbortController; promise: Promise<MediaStream | null>; listenOnly: boolean }>();
const voiceSocketOwners = new Map<string, Socket>();
type VoiceRecovery = {
	socket: Socket; joinedAt: number; realm: string | null; controller: AbortController; suspended: boolean;
	operation?: Promise<MediaStream | null>;
};
const voiceRecoveries = new Map<string, VoiceRecovery>();

function suspendVoiceCalls(socket: Socket): void {
	for (const pending of pendingVoiceJoins.values()) if (pending.socket === socket) pending.controller.abort();
	for (const session of callSessionManager.list()) {
		if (session.kind !== 'channel' || voiceSocketOwners.get(session.id) !== socket || pendingVoiceJoins.has(session.id)) continue;
		const previous = voiceRecoveries.get(session.id);
		if (previous?.socket === socket && previous.suspended) continue;
		previous?.controller.abort();
		voiceRecoveries.set(session.id, { socket, joinedAt: session.joinedAt,
			realm: groupMembership.realm(), controller: new AbortController(), suspended: true });
		channelLockWaits(session.id);
		retireChannelMedia(session.id);
	}
}

async function resumeVoiceCalls(socket: Socket): Promise<void> {
	if (groupMembership.realm() && !groupMembership.ready()) return;
	await Promise.all([...voiceRecoveries].map(([id, previous]) =>
		readmitVoiceSession(socket, id, previous).catch(() => null)));
}

/** One admission/transport path for reconnect and server-forced moves. */
function readmitVoiceSession(socket: Socket, id: string, previous: VoiceRecovery): Promise<MediaStream | null> {
	if (voiceRecoveries.get(id) !== previous || !previous.suspended || !socket.connected) return Promise.resolve(null);
	if (callSessionManager.get(id)?.joinedAt !== previous.joinedAt ||
		!get(listeningVoiceChannels).includes(id) || groupMembership.realm() !== previous.realm) {
		if (voiceRecoveries.get(id) === previous) voiceRecoveries.delete(id);
		return Promise.resolve(null);
	}
	const run: VoiceRecovery = { ...previous, socket, controller: new AbortController(), suspended: false, operation: undefined };
	voiceRecoveries.set(id, run);
	voiceSocketOwners.set(id, socket);
	const socketId = socket.id;
	const wanted = () => voiceRecoveries.get(id) === run && !run.controller.signal.aborted &&
		socket.connected && socket.id === socketId && groupMembership.realm() === run.realm &&
		callSessionManager.get(id)?.joinedAt === run.joinedAt && get(listeningVoiceChannels).includes(id);
	const check = () => { if (!wanted()) throw new DOMException('Voice recovery superseded', 'AbortError'); };
	const listenOnly = activeVoiceChannelId !== id;
	run.operation = (async () => {
		try {
			await admittedToRoom(socket, id, listenOnly, run.controller.signal, true);
			check();
			await ensureLocalAudioStream();
			check();
			socket.emit('set-voice-transmit-mode', { mode: get(voiceTransmitMode) });
			const transport = await resolveActiveTransport(id, 'channel', wanted);
			check();
			const outcome = await connectWithFallback({
				mode: transport === 'sfu' ? 'sfu-preferred' : getStoredCallTransportMode(),
				surface: 'channel', stillWanted: wanted, peerConnections: hasPeerConnection(),
				expectedParticipants: Math.max(get(voiceChannelMembers)[id]?.length ?? 1, 1),
				connect: async candidate => {
					check();
					await livekitCarries(id, candidate === 'sfu');
					check();
					if (candidate === 'wabidb') await connectWabidbCall(socket, id, `${brandName} User`, undefined, undefined, listenOnly);
					else if (candidate === 'sfu') await connectLivekitSfu(id, `${brandName} User`, run.controller.signal);
					else throw new Error(COMMUNITY_VOICE_P2P_REFUSAL); // effectiveChain never offers it
				}
			});
			check();
			const effective = outcome.active;
			if (effective !== 'p2p' || hasConnectedChannelPeer(id)) callSessionManager.markConnected(id, effective);
			await syncLocalAudioState();
			check();
			if (effective === 'wabidb') await resumeRoomCamera(id, wanted);
			check();
			wabidbSayWhatIsOff(id);
			return get(localStream);
		} catch (error) {
			if (wanted()) {
				if (error instanceof VoiceTimeoutError) error = toldAboutTimeout(error);
				const told = error instanceof VoiceTimeoutError ? error.message : deafenedByStaffReason(id);
				if (told) showToast(told, 'info');
				await handleForcedVoiceLeave(socket, id);
				pushVoiceChannelNotice(`Voice connection failed: ${error instanceof Error ? error.message : 'admission unavailable'}`);
			}
			throw error;
		} finally {
			if (voiceRecoveries.get(id) === run) voiceRecoveries.delete(id);
		}
	})();
	return run.operation;
}

export function joinVoiceChannel(socket: Socket, channelId: string, options: { listenOnly?: boolean } = {}): Promise<MediaStream | null> {
	const recovery = voiceRecoveries.get(channelId);
	if (recovery?.socket === socket && !recovery.suspended && recovery.operation) return recovery.operation;
	if (recovery) {
		recovery.controller.abort();
		voiceRecoveries.delete(channelId);
	}
	const pending = pendingVoiceJoins.get(channelId);
	// A cancelled attempt never gets anybody in: after it, this click asks the server again.
	if (pending?.socket === socket && !pending.controller.signal.aborted) return pending.promise;
	if (pending) {
		pending.controller.abort();
		// Let old-attempt cleanup finish before a replacement can own media.
		return pending.promise.catch(() => null).then(() => joinVoiceChannel(socket, channelId, options));
	}
	const controller = new AbortController();
	const promise = joinVoiceChannelAttempt(socket, channelId, controller.signal, options.listenOnly).finally(() => {
		if (pendingVoiceJoins.get(channelId)?.controller === controller) pendingVoiceJoins.delete(channelId);
	});
	pendingVoiceJoins.set(channelId, { socket, controller, promise,
		listenOnly: Boolean(options.listenOnly || get(activeCallSessionId) || (activeVoiceChannelId && activeVoiceChannelId !== channelId)) });
	return promise;
}

function cancelVoiceJoin(socket: Socket | null, channelId: string): void {
	const pending = pendingVoiceJoins.get(channelId);
	if (pending && (!socket || pending.socket === socket)) pending.controller.abort();
	const recovery = voiceRecoveries.get(channelId);
	if (recovery && (!socket || recovery.socket === socket)) {
		recovery.controller.abort();
		voiceRecoveries.delete(channelId);
	}
}

async function joinVoiceChannelAttempt(socket: Socket, channelId: string, signal: AbortSignal, forceListen = false) {
	const socketId = socket.id;
	const wanted = () => !signal.aborted && socket.connected && socket.id === socketId;
	if (!socket.connected) {
		callOfflineNotice.set(`No connection to server. Calls require an active connection to the ${brandName} server.`);
		throw new Error(`No connection to server. Calls require an active connection to the ${brandName} server.`);
	}

	if (activeVoiceChannelId === channelId) {
		// Reconnect recovery: the server's new socket has no voice presence
		// after a transport drop, so re-emit the primary join (not just the
		// subscribe) to restore presence + relay. Idempotent server-side.
		listeningVoiceChannels.update((channels) => (
			channels.includes(channelId) ? channels : [...channels, channelId]
		));
		try {
			await admittedToRoom(socket, channelId, false, signal, true);
			voiceSocketOwners.set(channelId, socket);
		} catch (error) {
			await handleForcedVoiceLeave(socket, channelId);
			if (!signal.aborted) handleMediaError(error as Error, 'starting');
			throw error;
		}
		// Heal the media layer: teardown paths can remove the wabidb relay
		// while these stores still say "connected" — silent one-way/no audio.
		// connectWabidbCall is a no-op when the relay is healthy, rebuilds it
		// (with capture ON — this is the primary channel) when missing.
		void connectWabidbCall(socket, channelId, `${brandName} User`).then(() => resumeRoomCamera(channelId, wanted)).catch((err) => {
			console.warn('[Calling] relay heal failed:', err);
		});
		syncWabidbCapture((cid) => shouldSendAudioToChannel(cid));
		return get(localStream);
	}

	// Joining a voice channel while a DM/group call is active keeps the call
	// running and makes the channel listen-only (TeamSpeak-style).
	const alreadyInCall = Boolean(get(activeCallSessionId)) || forceListen;
	const hasPrimaryVoiceChannel = Boolean(activeVoiceChannelId);

	try {
		// Nobody hears of a visit that a page without a microphone could not keep up.
		assertMediaDevicesAvailable();
		// Admission precedes microphone permission, optimistic UI and all media
		// routes. Socket.IO handlers are async: emit order is not completion.
		await admittedToRoom(socket, channelId, alreadyInCall || hasPrimaryVoiceChannel, signal);
		voiceSocketOwners.set(channelId, socket);
		// Leaving, or being taken out, ends the attempt at once, not when a slow answer comes.
		await untilAborted(prefetchTurnCredentials().catch((err) => {
			console.warn('[Calling] TURN prefetch failed, continuing without TURN', err);
		}), signal);
		signal.throwIfAborted();
		const activeTransport = await untilAborted(resolveActiveTransport(channelId, 'channel', wanted), signal);
		signal.throwIfAborted();
		// Refuse an impossible chain (P2P-only on community voice) before the
		// microphone prompt and before the session is registered.
		refuseEmptyChain(activeTransport === 'sfu' ? 'sfu-preferred' : getStoredCallTransportMode(), 'channel', 1, hasPeerConnection());
		const stream = await ensureLocalAudioStream();
		signal.throwIfAborted();
		const listenOnly = alreadyInCall || hasPrimaryVoiceChannel;
		if (!listenOnly) {
			activeVoiceChannelId = channelId;
			callMode.set('channel');
			isInCall.set(true);
			// The admission above set the microphone: off when the room or staff say so.
			isVideoOff.set(true);
			startLocalSpeakingMonitor(stream);
			startPerformanceGuard();
		}
		if (!listenOnly) {
			activeVoiceChannel.set({ id: channelId, name: resolveVoiceChannelDisplayName(channelId) });
		}
		listeningVoiceChannels.update((channels) => (
			channels.includes(channelId) ? channels : [...channels, channelId]
		));
		isInCall.set(true);
		if (!get(activeCallSessionId)) callMode.set('channel');
		// Phase 5: optimistic self-membership — the chip renders on click,
		// before the server roster echo (Discord-style fluidity). The echo's
		// voice-channel-state upsert is idempotent over this entry.
		const selfDbId = callAccountId();
		if (selfDbId) {
			_updateVoiceChannelMember(channelId, `user-${selfDbId}`, {
				username: getStoredUsername() ?? `${brandName} User`,
				isSpeaking: false
			});
		}
		if (!get(incomingCall) && !get(outgoingCall)) {
			incomingCall.set(null);
		}
		pushVoiceChannelNotice(`Joined voice: ${resolveVoiceChannelDisplayName(channelId)}`);
		// Presence was acknowledged before acquiring capture. Both relay and
		// P2P can now rely on this connection's server-owned roster slot.
		// Phase 2: the session model is the source of truth for connected
		// calls — register optimistically (lifecycle 'joining') so the UI can
		// render the chip before transport setup finishes.
		callSessionManager.register({
			id: channelId,
			channelId,
			kind: 'channel',
			// Resolved display name; socketConnectionCore backfills the real
			// name once the channel list hydrates (WO-5).
			name: resolveVoiceChannelDisplayName(channelId),
			direction: listenOnly ? 'listen' : 'transmit'
		});
		// T2: declarative fallback chain — previously a wabidb failure here was
		// caught + logged with NO fallback (user silently deaf).
		const rosterSize = get(voiceChannelMembers)[channelId]?.length ?? 1;
		const outcome = await connectWithFallback({
			mode: activeTransport === 'sfu' ? 'sfu-preferred' : getStoredCallTransportMode(),
			surface: 'channel' as CallSurface,
			stillWanted: wanted,
			peerConnections: hasPeerConnection(),
			expectedParticipants: Math.max(rosterSize, 1),
			connect: async (transport) => {
				await livekitCarries(channelId, transport === 'sfu'); // the sign first, then the first sound
				signal.throwIfAborted();
				if (transport === 'sfu') {
					await connectLivekitSfu(channelId, `${brandName} User`, signal);
				} else if (transport === 'wabidb') {
					await connectWabidbCall(socket, channelId, `${brandName} User`, undefined, undefined, listenOnly);
				} else {
					// Community voice never uses direct P2P: server mute, deafen and
					// listen-only cannot be enforced on browser-to-browser RTP.
					// effectiveChain already drops it; this is the backstop.
					throw new Error(COMMUNITY_VOICE_P2P_REFUSAL);
				}
			}
		});
		// The shared transport diagnostic can change while another session
		// connects. This session owns the result of its own fallback chain.
		const effectiveTransport = outcome.active;
		signal.throwIfAborted();
		if (effectiveTransport !== 'p2p' || hasConnectedChannelPeer(channelId)) {
			callSessionManager.markConnected(channelId, effectiveTransport);
		}
		if (!listenOnly) {
			callSessionManager.setFocus(channelId);
			// Auto-spawn contract: an active (non listen-only) channel join
			// opens the embedded call panel unless the user dismissed it.
			autoOpenChannelCallPanel();
		}
		syncSpatialAudioGraph();
		playCallActionSound('join', sessionSoundOptionsFor(channelId));
		callOfflineNotice.set(null);
		return stream;
	} catch (error) {
		console.error('Error joining voice channel:', error);
		// A server move can retire this attempt without awaiting a permission
		// dialog. Its late catch must not erase a subsequent visit to this ID.
		if (pendingVoiceJoins.get(channelId)?.controller.signal !== signal) throw error;
		const cancelled = signal.aborted;
		if (error instanceof VoiceTimeoutError) error = toldAboutTimeout(error);
		const deafened = deafenedByStaffReason(channelId);
		if (deafened) error = new Error(deafened);
		const told = error instanceof VoiceTimeoutError ? error.message : deafened;
		const selfDbId = callAccountId();
		if (selfDbId) _removeVoiceChannelMember(channelId, `user-${selfDbId}`, socketId);
		// A failed setup still owns peers and possibly screen/capture work.
		// Reuse scoped leave rather than maintaining a second partial teardown.
		await leaveVoiceChannel(socket, channelId, {
			notifyServer: socket.id === socketId,
			notice: `Voice connection failed: ${error instanceof Error ? error.message : 'setup unavailable'}`
		});
		if (!cancelled && isFailedModuleLoad(error)) callOfflineNotice.set('Could not join the voice room. Check your connection and try again.');
		if (!cancelled && told) showToast(told, 'info');
		else if (!cancelled) handleMediaError(error as DOMException, 'starting');
		throw error;
	}
}

export async function leaveVoiceChannel(socket: Socket | null, channelId: string,
	options: { notifyServer?: boolean; notice?: string } = {}) {
	cancelVoiceJoin(socket, channelId);
	voiceSocketOwners.delete(channelId);
	const isPrimary = activeVoiceChannelId === channelId;
	if (options.notifyServer !== false && socket?.connected) {
		// Also cancel a primary admission that has not reached local state yet.
		const pending = pendingVoiceJoins.get(channelId);
		if (isPrimary || (pending?.socket === socket && !pending.listenOnly)) socket.emit('voice-channel-leave', { channelId });
		socket.emit('voice-channel-unsubscribe', { channelId });
	}
	cancelChannelScreenShare(channelId);
	endChannelLock(channelId);
	for (const [key, peer] of peerConnections) if (peer.channelId === channelId) cleanupPeerConnection(key);
	void disconnectWabidbChannel(channelId);
	if (getLivekitChannelId() === channelId) void disconnectLivekitSfu({ preserveCallState: true });
	callSessionManager.unregister(channelId);
	detachSessionAudioChain(channelId);
	if (isPrimary) {
		activeVoiceChannelId = null;
		activeVoiceChannel.set(null);
	}
	listeningVoiceChannels.update(ids => ids.filter(id => id !== channelId));
	if (!activeVoiceChannelId && !get(listeningVoiceChannels).length) keepRoomMute(null);
	// Whoever only listens to other rooms from now on shows nobody anything, and has no button for it.
	if (isPrimary && !get(activeCallSessionId) && !answersUnderWay) stopCallCamera();
	pushVoiceChannelNotice(options.notice ?? `Left voice: ${channelId}`);
	playCallActionSound('leave', sessionSoundOptionsFor(channelId));

	// One leave owns one session, including the primary. Never erase the
	// group or other listeners from the graph while their relays keep running.
	// A call that is just beginning has the microphone already, and opens the camera.
	if (get(activeCallSessionId) || groupCallRun || answersUnderWay || startsUnderWay || activeVoiceChannelId || get(listeningVoiceChannels).length || callSessionManager.list().length ||
		[...pendingVoiceJoins].some(([id, run]) => id !== channelId && !run.controller.signal.aborted)) {
		void syncLocalAudioState();
		return;
	}

	const stream = get(localStream);
	if (stream) {
		stream.getTracks().forEach(track => track.stop());
		localStream.set(null);
	}
	clearActiveAudioCaptureSession();

	const screenStream = get(localScreenStream);
	if (screenStream) {
		screenStream.getTracks().forEach(track => track.stop());
		localScreenStream.set(null);
	}

	isInCall.set(false);
	isSharing.set(false);
	isMuted.set(false);
	isDeafened.set(false);
	isVideoOff.set(true);
	channelCallPanelOpen.set(false);
	activeVoiceChannel.set(null);
	activeGroupCall.set(null);
	callMode.set(null);

	const callKeys: string[] = [];
	peerConnections.forEach((state, key) => {
		if (state.type === 'call') {
			callKeys.push(key);
		}
	});
	callKeys.forEach(key => cleanupPeerConnection(key));

	activeCalls.set([]);
	for (const timerId of remoteVideoMuteDebounceTimers.values()) {
		clearTimeout(timerId);
	}
	remoteVideoMuteDebounceTimers.clear();
	callParticipants.clear();
	voiceParticipantLabels.clear();
	stopAllRemoteSpeakingMonitors();
	stopLocalSpeakingMonitor();
	screenShares.set([]);
	if (peerConnections.size === 0) {
		connectionState.set('idle');
	}
	stopPerformanceGuard();
	clearAudioPerformanceFallbackOverride();
	stopCallDiagnosticsPolling('idle');
	disposeSpatialAudioEngine();
	spatialFallbackNoticeShown = false;
	spatialAudioRuntimeStatus.update((state) => ({
		...state,
		active: false,
		effectiveMode: 'off',
		fallbackReason: null
	}));

	void disconnectLivekitSfu();
	void disconnectWabidbCall();
}

/**
 * The server relocated this socket's voice presence (moderator drag, breakout
 * auto-assign, breakout close). The roster move alone leaves our media session
 * on the old channel — re-tune it so audio actually follows the user.
 */
export async function handleForcedVoiceMove(
	socket: Socket,
	fromChannelId: string,
	toChannelId: string
): Promise<void> {
	if (!socket.connected || fromChannelId === toChannelId) return;
	const pending = pendingVoiceJoins.get(fromChannelId);
	if (voiceSocketOwners.get(fromChannelId) !== socket && pending?.socket !== socket) return;
	const source = callSessionManager.get(fromChannelId);
	if (!source && (!pending || pending.controller.signal.aborted)) return;
	const isPrimary = activeVoiceChannelId === fromChannelId || (pending?.socket === socket && !pending.listenOnly);
	const destination = callSessionManager.get(toChannelId);
	const controls = destination ?? source;
	const transferFocus = source?.focus === 'focused';
	// The server already moved presence. Retire the source BEFORE awaiting any
	// HTTP/admission/codec work. Old catches cannot erase a later visit here.
	cancelVoiceJoin(socket, fromChannelId);
	pendingVoiceJoins.delete(fromChannelId);
	voiceSocketOwners.delete(fromChannelId);
	endChannelLock(fromChannelId);
	retireChannelMedia(fromChannelId, true);
	cancelVoiceJoin(socket, toChannelId);
	pendingVoiceJoins.delete(toChannelId);
	if (destination) retireChannelMedia(toChannelId);
	if (isPrimary) {
		activeVoiceChannelId = toChannelId;
		activeVoiceChannel.set({ id: toChannelId, name: resolveVoiceChannelDisplayName(toChannelId) });
	}
	listeningVoiceChannels.update(ids => [...new Set([...ids.filter(id => id !== fromChannelId), toChannelId])]);
	// Moving intent is visible but NOT a connected/successful transport.
	const session = callSessionManager.register({ id: toChannelId, channelId: toChannelId,
		kind: 'channel', name: resolveVoiceChannelDisplayName(toChannelId),
		direction: controls?.direction ?? (isPrimary ? 'transmit' : 'listen'), volume: controls?.volume });
	if (controls) callSessionManager.setSessionMuted(toChannelId, controls.muted);
	if (transferFocus) callSessionManager.setFocus(toChannelId);
	callSessionManager.unregister(fromChannelId);
	detachSessionAudioChain(fromChannelId);
	callSessionManager.markReconnecting(toChannelId);
	voiceSocketOwners.set(toChannelId, socket);
	isInCall.set(true);
	if (!get(activeCallSessionId)) callMode.set('channel');
	const transfer: VoiceRecovery = { socket, joinedAt: session.joinedAt,
		realm: groupMembership.realm(), controller: new AbortController(), suspended: true };
	voiceRecoveries.set(toChannelId, transfer);
	await readmitVoiceSession(socket, toChannelId, transfer);
	// A newer move/disconnect may have replaced this operation while it waited.
	if (voiceSocketOwners.get(toChannelId) !== socket || callSessionManager.get(toChannelId)?.joinedAt !== session.joinedAt) return;
	pushVoiceChannelNotice(`Moved to ${resolveVoiceChannelDisplayName(toChannelId)}`);
	playCallActionSound('join', sessionSoundOptionsFor(toChannelId));
	syncSpatialAudioGraph();
}

/** Staff muted, deafened or lifted something while this device is in the room. */
export function handleVoiceRestrictions(socket: Socket, payload: Record<string, unknown>): void {
	const channelId = typeof payload.channelId === 'string' ? payload.channelId : '';
	if (!channelId || voiceSocketOwners.get(channelId) !== socket) return;
	const before = updateVoiceRestrictions(channelId, payload);
	const now = getVoiceAdmission(channelId);
	if (!before || !now) return;
	const t = get(_);
	if (channelId === activeVoiceChannelId) {
		if (now.serverMuted && !before.serverMuted) {
			if (microphoneBlockedReason()) {
				isMuted.set(true);
				isLocalSpeaking.set(false);
			}
			cancelChannelScreenShare(channelId);
		} else if (before.serverMuted && !now.serverMuted) {
			// The microphone stays off until the person switches it on; say so to the room.
			emitVoiceSelfState();
		}
		void syncLocalAudioState();
	}
	if (now.serverMuted !== before.serverMuted || now.serverDeafened !== before.serverDeafened) {
		showToast(voiceRestrictionText(channelId, { ...now, listenOnlyReason: null }, t)
			|| t(before.serverMuted ? 'voice_rules.lifted_mute' : 'voice_rules.lifted_deafen'), 'info');
	}
	// The mute took this device off the room's list; join again to keep listening.
	if (payload.listed === false && channelId === activeVoiceChannelId) {
		void joinVoiceChannel(socket, channelId).catch(() => undefined);
	}
}

export async function handleForcedVoiceLeave(socket: Socket, channelId: string): Promise<void> {
	if (!socket || !channelId) return;
	if (groupCallRun?.channelId === channelId && groupCallRun.socket === socket) { revokeGroupCall(channelId); return; }
	if (voiceSocketOwners.get(channelId) !== socket && pendingVoiceJoins.get(channelId)?.socket !== socket) return;
	await leaveVoiceChannel(socket, channelId, { notifyServer: false, notice: 'You were removed from the voice channel' });
}

/** The refusal in the person's own language and time. */
function toldAboutTimeout(error: VoiceTimeoutError): VoiceTimeoutError {
	return new VoiceTimeoutError(voiceTimeoutText('refused', error.until, get(_), get(currentLocale)), error.until);
}

/**
 * A timeout ends every community voice room on this device, also one being joined or one the
 * person is just being moved to. A direct or group call goes on.
 */
export async function leaveVoiceRoomsForTimeout(socket: Socket): Promise<void> {
	const rooms = new Set([...voiceSocketOwners.keys(), ...pendingVoiceJoins.keys(), ...voiceRecoveries.keys(), ...get(listeningVoiceChannels)]);
	if (activeVoiceChannelId) rooms.add(activeVoiceChannelId);
	for (const room of rooms) {
		if (groupCallRun?.channelId !== room) await leaveVoiceChannel(socket, room, { notifyServer: false });
	}
}

/** Calls between two people that are just beginning. */
let answersUnderWay = 0, startsUnderWay = 0;

export async function startCall(
	socket: Socket,
	targetUserId: string,
	isVideoCall: boolean = false,
	options: { scope?: ExperimentalWabidbCallScope; displayName?: string } = {}
) {
	const taken = () => Boolean(groupCallRun || get(activeCallSessionId) || get(outgoingCall) || get(incomingCall));
	if (taken()) throw new Error('A call is already active or ringing');
	let overtaken = false;
	startsUnderWay++;
	try {
		if (!socket.connected) {
			callOfflineNotice.set(`No connection to server. Calls require an active connection to the ${brandName} server.`);
			throw new Error(`No connection to server. Calls require an active connection to the ${brandName} server.`);
		}

		await Promise.all([bringLocks(), prefetchTurnCredentials().catch((err) => {
			console.warn('[Calling] TURN prefetch failed, continuing without TURN', err);
		})]);
		await resolveActiveTransport();
		const stream = await ensureLocalAudioStream();
		if (isVideoCall && needsCamera(stream)) {
			const cameraStream = await openCamera();
			const cameraTrack = cameraStream.getVideoTracks()[0];
			// Not added when this start is refused below: nobody would switch it off again.
			if (cameraTrack && !taken()) { stream.addTrack(cameraTrack); cameraCame(); }
			else cameraTrack?.stop();
		}
		// Somebody rang while the microphone started. Going on would hide that call, and the other
		// person would hear it ring with nobody there.
		overtaken = taken();
		if (overtaken) throw new Error('A call is already active or ringing');

		callMode.set('direct');
		autoOpenChannelCallPanel({ pictures: isVideoCall, answered: false });
		// Keep an active primary voice channel as a listen-only backdrop
		// (TeamSpeak style) instead of tearing it down.
		if (!activeVoiceChannelId) {
			activeVoiceChannel.set(null);
		}
		activeGroupCall.set(null);
		activeCallSessionId.set(directCallSessionKey(targetUserId));
		const lock = beginLock(targetUserId, 'caller');
		giveCameraToCall(isVideoCall); // first, because the next step makes the picture black when the button says off
		giveMicrophoneToCall();
		connectionState.set('signaling');
		const requestId = `direct-${Date.now()}-${++nextDirectCallRequest}`;
		// Route handshake: say which routes this device's Call route setting
		// permits. The person answering picks the plan both sides follow. An
		// empty list (direct-only in an engine without WebRTC) offers nothing
		// and leaves the call un-negotiated, as before the handshake existed.
		const offeredRoutes = directRoutesFor(getStoredCallTransportMode(), hasPeerConnection());
		const routes = offeredRoutes.length > 0 ? offeredRoutes : undefined;
		outgoingCall.set({
			targetUserId,
			requestId,
			username: options.displayName?.trim() || 'User',
			isVideoCall,
			startedAt: Date.now(),
			status: 'connecting',
			scope: 'direct',
			routes
		});

		sayWhatIsOver(socket); // an earlier call to the same person, before this one rings
		const scope = options.scope ?? 'unknown';
		const fallbackToP2P = getStoredCallTransportMode() === 'p2p-only';
		// With this the other device can lock the call before the first word.
		const card = await lock.card();
		if (!fallbackToP2P) await markExperimentalWabidbCallAttempt({ targetUserId, isVideoCall, scope });
		// Given up meanwhile: it must not ring over there now, with nobody here.
		if (get(outgoingCall)?.requestId !== requestId) return stream;
		socket.emit('call-initiate', {
			targetUserId,
			isVideoCall,
			requestId,
			routes,
			lock: card,
			...(!fallbackToP2P && {
				experimental: {
					label: 'experimental-wabidb-call',
					route: 'desktop-wabidb',
					scope
				}
			})
		});
		outgoingRingDeadline.arm(requestId, () => {
			const pending = get(outgoingCall);
			if (pending?.requestId !== requestId) return;
			sayItIsOver(socket, 'call-cancel', { targetUserId });
			teardownCallSessionOnly();
			callOfflineNotice.set(pending.status === 'ringing'
				? noAnswerNotice(pending.username)
				: 'Could not reach the call service. Check your connection and try again.');
		});

		callOfflineNotice.set(null);
		return stream;
	} catch (error) {
		if (overtaken) {
			// The microphone goes off again unless another call or its answer has it now.
			if (!answersUnderWay && !groupCallRun && !get(activeCallSessionId) && !get(outgoingCall) && !activeVoiceChannelId && !pendingVoiceJoins.size && !get(listeningVoiceChannels).length) {
				get(localStream)?.getTracks().forEach(track => track.stop());
				localStream.set(null);
				clearActiveAudioCaptureSession();
				stopLocalSpeakingMonitor();
				isLocalSpeaking.set(false);
				isInCall.set(false); // the room it was pressed in may have been left meanwhile
			}
			throw error;
		}
		outgoingRingDeadline.clear();
		console.error('Error starting call:', error);
		callOfflineNotice.set('Could not start the call. Check your connection and try again.');
		stopCallCamera();
		const leakedStream = get(localStream);
		if (leakedStream && !inVoiceRoom()) {
			leakedStream.getTracks().forEach(track => track.stop());
			localStream.set(null);
		}
		handleMediaError(error as DOMException, 'starting');
		endLock();
		activeCallSessionId.set(null);
		outgoingCall.set(null);
		if (!inVoiceRoom()) {
			isInCall.set(false);
		}
		giveMicrophoneBack();
		throw error;
	} finally {
		startsUnderWay--;
	}
}

async function enterEstablishedGroupCall(
	channelId: string,
	channelName: string,
	localDisplayName: string,
	options: { clearOutgoing?: boolean; playJoinSound?: boolean; socket: Socket; run: GroupCallRun }
): Promise<void> {
	checkGroupRun(options.run);
	const stream = get(localStream);
	const alreadyInSameGroupCall = callSessionManager.get(channelId)?.kind === 'group';

	if (!alreadyInSameGroupCall) {
		isInCall.set(true);
		callMode.set('group');
		autoOpenChannelCallPanel({ pictures: options.run.pictures, answered: true });
		// Keep an active primary voice channel as a listen-only backdrop
		// (TeamSpeak style) instead of tearing it down.
		if (!activeVoiceChannelId) {
			activeVoiceChannel.set(null);
		}
		activeGroupCall.set({ id: channelId, name: channelName });
		activeCallSessionId.set(groupCallSessionKey(channelId));
		// Phase 2: group calls are sessions too — a DM/voice-channel backdrop
		// demotes to background while the group call takes focus.
		callSessionManager.register({
			id: channelId,
			channelId,
			kind: 'group',
			name: channelName,
			direction: 'transmit'
		});
		connectionState.set('signaling');
		giveMicrophoneToCall();
		isVideoOff.set(!Boolean(stream?.getVideoTracks()[0]));
		if (stream) startLocalSpeakingMonitor(stream);
		startPerformanceGuard();
		syncSpatialAudioGraph();
		if (options.playJoinSound !== false) {
			playCallActionSound('join', sessionSoundOptionsFor(channelId));
		}
	}

	if (options.clearOutgoing) {
		outgoingCall.set(null);
	}

	const activeTransport = await resolveActiveTransport(channelId, 'group', () => groupRunCurrent(options.run));
	checkGroupRun(options.run);
	// T2: previously this path logged "will use P2P" on total failure WITHOUT
	// establishing anything. The executor now walks the whole chain and
	// surfaces callOfflineNotice on exhaustion.
	const outcome = await connectWithFallback({
		mode: activeTransport === 'sfu' ? 'sfu-preferred' : getStoredCallTransportMode(),
		surface: 'group' as CallSurface,
		stillWanted: () => groupRunCurrent(options.run),
		peerConnections: hasPeerConnection(),
		expectedParticipants: Math.max(get(groupCallRingingTargets).length + 1, 1),
		connect: async (transport) => {
			await livekitCarries(channelId, transport === 'sfu'); // the sign first, then the first sound
			if (transport === 'sfu') {
				await connectLivekitSfu(channelId, localDisplayName || `${brandName} User`, options.run.controller.signal);
			} else if (transport === 'wabidb' && options.socket) {
				await connectWabidbCall(options.socket, channelId, localDisplayName || `${brandName} User`);
			} else if (transport === 'p2p') {
				console.warn('[Calling] Group p2p tail reached — mesh audio only');
			}
		}
	});
	checkGroupRun(options.run);
	const effectiveTransport = outcome.active;
	if (effectiveTransport !== 'p2p' || hasConnectedChannelPeer(channelId)) {
		callSessionManager.markConnected(channelId, effectiveTransport);
	}
	if (effectiveTransport === 'wabidb' && !get(isVideoOff) && stream?.getVideoTracks().length) {
		const { wabidbStartVideo } = await import('./callingWabidb');
		checkGroupRun(options.run);
		const camera = new MediaStream(stream.getVideoTracks().map(track => track.clone()));
		const started = await wabidbStartVideo('camera', camera, channelId, () => groupRunCurrent(options.run));
		checkGroupRun(options.run);
		if (!started) pushVoiceChannelNotice('Camera relay unavailable; camera may still connect through P2P');
	}
	if (!alreadyInSameGroupCall) callSessionManager.setFocus(channelId);
}

function removeGroupCallRingingTarget(stableUserId: string): void {
	if (!stableUserId) return;
	groupCallRingingTargets.update((targets) => targets.filter((target) => target.stableUserId !== stableUserId));
}

function maybeDismissEmptyPendingGroupCall(): void {
	// Not `isInCall`: that is also true for somebody who only sits in a voice room.
	if (callSessionManager.list().some(({ kind }) => kind !== 'channel')) return;
	if (get(callMode) !== 'group') return;
	if (get(groupCallRingingTargets).length > 0) return;
	const id = groupCallRun?.channelId ?? get(activeGroupCall)?.id;
	if (id) revokeGroupCall(id);
}

export function startGroupCall(
	socket: Socket, channelId: string, channelName: string, isVideoCall = false,
	options: { localDisplayName?: string; invitees?: GroupCallRingingTarget[] } = {}
): Promise<MediaStream> {
	return beginGroupCall(socket, channelId, channelName, isVideoCall, options);
}

function beginGroupCall(
	socket: Socket, channelId: string, channelName: string, isVideoCall: boolean,
	options: { localDisplayName?: string; invitees?: GroupCallRingingTarget[] }, callerId?: string
): Promise<MediaStream> {
	if (groupCallRun?.channelId === channelId && groupCallRun.socket === socket) return groupCallRun.operation;
	// Guards are outside the attempt's catch: rejecting a second click must
	// never clean up the call that already owns the microphone.
	if (!socket.connected) return Promise.reject(new Error('Calls require an active server connection'));
	if (!groupMembership.ready() || groupMembership.revision(channelId) === null) {
		return Promise.reject(new Error('Reconnect to refresh group membership before joining a call'));
	}
	if (groupCallRun || get(activeCallSessionId) || get(outgoingCall) ||
		(get(incomingCall) && (!callerId || get(incomingCall)?.channelId !== channelId))) {
		return Promise.reject(new Error('A call is already active or ringing'));
	}
	let access: () => boolean;
	try { access = captureGroupAccess(channelId); }
	catch (error) { return Promise.reject(error); }
	if (!access()) return Promise.reject(new Error('Group call access is no longer available'));
	let prepared!: () => void;
	let rejectReady!: (error: unknown) => void;
	const ready = new Promise<void>((resolve, reject) => { prepared = resolve; rejectReady = reject; });
	void ready.catch(() => {}); // no peer may be waiting when capture is cancelled
	const run: GroupCallRun = {
		channelId, socket, socketId: socket.id, access, controller: new AbortController(),
		ready, prepared, rejectReady, established: false, cameraTracks: new Set(), departures: new Map(), leftAt: new Map(),
		operation: null as unknown as Promise<MediaStream>,
		suspended: false, answers: callerId !== undefined, pictures: isVideoCall, membershipRevision: groupMembership.revision(channelId) ?? '0',
		name: channelName, localName: options.localDisplayName?.trim() || `${brandName} User`,
		disconnected: () => suspendGroupCall(socket)
	};
	groupCallRun = run;
	socket.on('disconnect', run.disconnected);
	const localDisplayName = options.localDisplayName?.trim() || `${brandName} User`;
	// The ringing view owns cancellation even while admission is pending.
	if (!callerId) outgoingCall.set({
		channelId, channelName, username: channelName.trim() || 'Group', isVideoCall,
		startedAt: Date.now(), status: 'connecting', scope: 'group', localDisplayName
	});
	run.operation = (async () => {
		let asked = false;
		try {
			// First of all: a page that gets no microphone rings nobody, and an answer it can't
			// give leaves this person's other devices ringing.
			assertMediaDevicesAvailable();
			const { established: alreadyEstablished } = await admitted(run, (card) => {
				asked = true;
				return callerId ? requestGroupCallAnswer(socket, channelId, callerId, isVideoCall, card, ensureChannelMembership, run.controller.signal)
					: requestGroupCallStart(socket, channelId, isVideoCall, card, ensureChannelMembership, run.controller.signal);
			});
			await prefetchTurnCredentials().catch(err => console.warn('[Calling] TURN prefetch failed:', err));
			checkGroupRun(run);
			const stream = await ensureLocalAudioStream();
			checkGroupRun(run);
			if (isVideoCall && needsCamera(stream)) {
				const cameraStream = await openCamera();
				if (!groupRunCurrent(run) || !socket.connected || socket.id !== run.socketId) {
					cameraStream.getTracks().forEach(track => track.stop());
					checkGroupRun(run);
				}
				for (const track of cameraStream.getVideoTracks()) { run.cameraTracks.add(track); stream.addTrack(track); }
				cameraCame();
			}
			checkGroupRun(run);
			callMode.set('group');
			autoOpenChannelCallPanel({ pictures: isVideoCall, answered: false });
			activeGroupCall.set({ id: channelId, name: channelName });
			activeCallSessionId.set(groupCallSessionKey(channelId));
			groupCallRingingTargets.set(callerId ? [] : options.invitees || []);
			giveCameraToCall(isVideoCall);
			for (const track of stream.getVideoTracks()) run.cameraTracks.add(track); // the one of a voice room ends with this call too
			connectionState.set('signaling');
			run.prepared();
			if (!callerId && !alreadyEstablished) {
				outgoingCall.update(pending => pending?.channelId === channelId ? { ...pending, status: 'ringing' } : pending);
				outgoingRingDeadline.arm(`group:${channelId}`, () => {
					if (!groupRunCurrent(run) || run.established) return;
					if (socket.connected) socket.emit('call-cancel', { channelId });
					revokeGroupCall(channelId);
					callOfflineNotice.set(noAnswerNotice(channelName, true));
				});
			}
			if (callerId || alreadyEstablished) {
				await establishOwnedGroupCall(run, channelName, localDisplayName, true);
				checkGroupRun(run);
				if (get(incomingCall)?.channelId === channelId) incomingCall.set(null);
			}
			callOfflineNotice.set(null);
			return stream;
		} catch (error) {
			run.rejectReady(error);
			if (groupCallRun === run) {
				// Same-connection cleanup only. Never buffer a leave that could
				// later remove a fresh call after reconnect or re-add.
				if (asked && socket.connected && socket.id === run.socketId && run.access()) socket.emit('group-call-leave', { channelId });
				revokeGroupCall(channelId);
				if (!(error instanceof DOMException && error.name === 'AbortError')) {
					callOfflineNotice.set(isFailedModuleLoad(error) ? 'Could not join the group call. Check your connection and try again.'
						: error instanceof Error ? error.message : 'Could not join the group call');
					handleMediaError(error as DOMException, callerId ? 'answering' : 'starting');
				}
			}
			throw error;
		}
	})();
	return run.operation;
}

function establishOwnedGroupCall(run: GroupCallRun, name: string, localName: string, clearOutgoing: boolean): Promise<void> {
	checkGroupRun(run);
	return run.entering ??= enterEstablishedGroupCall(run.channelId, name, localName,
		{ clearOutgoing, playJoinSound: true, socket: run.socket, run }).then(() => {
			checkGroupRun(run);
			run.established = true;
		}).catch(error => {
			if (groupCallRun === run) {
				if (run.socket.connected && run.socket.id === run.socketId && run.access()) run.socket.emit('group-call-leave', { channelId: run.channelId });
				revokeGroupCall(run.channelId);
			}
			throw error;
		});
}

export function beginEstablishedDirectCall(): boolean {
	const pending = get(outgoingCall);
	if (!pending || pending.scope === 'group') {
		return false;
	}
	outgoingRingDeadline.clear(pending.requestId);

	const stream = get(localStream);
	isInCall.set(true);
	callMode.set('direct');
	autoOpenChannelCallPanel({ pictures: pending.isVideoCall, answered: true });
	// Keep an active primary voice channel as a listen-only backdrop
	// (TeamSpeak style) instead of tearing it down.
	if (!activeVoiceChannelId) {
		activeVoiceChannel.set(null);
	}
	activeGroupCall.set(null);
	activeCallSessionId.set(directCallSessionKey(pending.targetUserId || ''));
	// Phase 2: the DM call is a session; any voice-channel backdrop demotes
	// to background while the direct call takes focus.
	callSessionManager.register({
		id: directCallSessionKey(pending.targetUserId || ''),
		channelId: null,
		kind: 'direct',
		name: pending.username || pending.targetUserId || 'Direct call',
		direction: 'transmit',
		participants: [{ userId: pending.targetUserId || '', username: pending.username }]
	});
	connectionState.set('signaling');
	outgoingCall.set(null);
	if (stream) startLocalSpeakingMonitor(stream);
	startPerformanceGuard();
	syncSpatialAudioGraph();
	callSessionManager.setFocus(directCallSessionKey(pending.targetUserId || ''));
	playCallActionSound('join', sessionSoundOptionsFor(directCallSessionKey(pending.targetUserId || '')));
	return true;
}

export async function answerCall(
	socket: Socket,
	callerId: string,
	isVideoCall: boolean = false,
	options: { channelId?: string; channelName?: string; localDisplayName?: string } = {}
) {
	if (options.channelId) return beginGroupCall(socket, options.channelId,
		options.channelName || options.channelId, isVideoCall, options, callerId);
	if (groupCallRun) throw new Error('A group call is already active or ringing');
	// Route handshake: agree one plan from the caller's offer and this device's
	// Call route setting, before asking for the microphone. `undefined` means
	// the caller's app (or the server) is older and sent no offer: answer the
	// way calls were answered before the handshake.
	const ringing = get(incomingCall);
	const callerRoutes = ringing?.userId === callerId && !ringing.channelId ? ringing.routes : undefined;
	const plan = callerRoutes
		? agreeDirectRoute(callerRoutes, directRoutesFor(getStoredCallTransportMode(), hasPeerConnection()))
		: undefined;
	if (plan === null) {
		// One side is direct-only and the other server-only. Connecting anyway
		// would break one person's explicit choice, so say why instead.
		decline(socket, ringing, callerId, { reason: 'route_mismatch' });
		incomingCall.set(null);
		callOfflineNotice.set(DIRECT_ROUTE_MISMATCH_NOTICE);
		return null;
	}
	answersUnderWay++;
	try {
		await bringLocks();
		const lock = beginLock(callerId, 'called');
		await lock.met(ringing?.userId === callerId ? ringing.lock : undefined);
		if (lock.view.state === 'wrong') {
			decline(socket, ringing, callerId, { reason: 'could_not_answer' });
			endLock();
			incomingCall.set(null);
			callOfflineNotice.set(get(_)('calls.lock_wrong'));
			return null;
		}
		await prefetchTurnCredentials().catch((err) => {
			console.warn('[Calling] TURN prefetch failed, continuing without TURN', err);
		});
		const stream = await ensureLocalAudioStream();
		if (isVideoCall && needsCamera(stream)) {
			const cameraStream = await openCamera();
			const cameraTrack = cameraStream.getVideoTracks()[0];
			if (cameraTrack) {
				stream.addTrack(cameraTrack);
				cameraCame();
			}
		}

		{
			// A negotiated call follows its plan; only an un-negotiated one
			// reads this device's own setting.
			const activeTransport = plan ? plan.primary : await resolveActiveTransport();
			isInCall.set(true);
			callMode.set('direct');
			autoOpenChannelCallPanel({ pictures: isVideoCall, answered: true });
			// Keep an active primary voice channel as a listen-only backdrop
			// (TeamSpeak style) instead of tearing it down.
			if (!activeVoiceChannelId) {
				activeVoiceChannel.set(null);
			}
			activeGroupCall.set(null);
			activeCallSessionId.set(directCallSessionKey(callerId));
			// Phase 2: DM answer registers the session and takes focus.
			callSessionManager.register({
				id: directCallSessionKey(callerId),
				channelId: null,
				kind: 'direct',
				name: directCallName(ringing, callerId) ?? 'Direct call',
				direction: 'transmit',
				participants: [{ userId: callerId, username: directCallName(ringing, callerId) ?? '' }]
			});
			connectionState.set('signaling');
			giveCameraToCall(isVideoCall); // first, as in `startCall`
			giveMicrophoneToCall();
			startLocalSpeakingMonitor(stream);
			startPerformanceGuard();
			syncSpatialAudioGraph();
			playCallActionSound('join', sessionSoundOptionsFor(directCallSessionKey(callerId)));

			const localName = options.localDisplayName?.trim() || `${brandName} User`;
			if (plan) beginDirectRoute(socket, callerId, plan, localName);
			// T2: DM callee joins via the same fallback chain. The caller (in
			// createCallOffer) will have already connected with the shared DM
			// session key when the relay head succeeds.
			// With a plan the chain is the plan's: direct-first connects nothing
			// here (the caller's offer follows; the tracker owns the fallback),
			// server-first joins the relay and keeps direct only if the plan does.
			const outcome = await connectWithFallback({
				mode: plan
					? (plan.primary === 'p2p' ? 'p2p-only' : plan.fallback === 'p2p' ? 'auto' : 'wabidb')
					: activeTransport === 'wabidb' ? getStoredCallTransportMode() : (activeTransport === 'sfu' ? 'sfu-preferred' : 'p2p-only'),
				surface: 'direct' as CallSurface,
				expectedParticipants: 2,
				peerConnections: hasPeerConnection(),
				connect: async (transport) => {
					if (transport === 'wabidb') {
						try {
							await connectWabidbCall(
								socket,
								callerId || 'direct-call',
								localName,
								undefined,
								callerId,
							);
						} catch (err) {
							// The voice room this call was to be taken from keeps its own connection.
							await (activeVoiceChannelId ? disconnectWabidbChannel(callerId) : disconnectWabidbCall());
							throw err;
						}
					}
					// 'p2p': the answer path below negotiates the P2P mesh natively;
					// 'sfu': LiveKit DM rooms are not wired — treat as failure and
					// let the chain continue.
					if (transport === 'sfu') throw new Error('LiveKit DM path not wired');
				}
			});
			if (outcome.active === 'wabidb') {
				callSessionManager.markConnected(directCallSessionKey(callerId), 'wabidb');
				if (isVideoCall && stream.getVideoTracks().length && wabidbVideoTransportLive(callerId)) {
					const camera = new MediaStream(stream.getVideoTracks().map(track => track.clone()));
					if (!await wabidbStartVideo('camera', camera, callerId)) {
						isVideoOff.set(true);
						pushVoiceChannelNotice('Camera relay unavailable; voice call continues');
					}
				} else if (isVideoCall && stream.getVideoTracks().length && !directConnectionsAllowed(callerId)) {
					// No relay video lane, and this call may not open the direct
					// camera connection that would otherwise carry it.
					for (const track of stream.getVideoTracks()) { stream.removeTrack(track); track.stop(); }
					isVideoOff.set(true);
					pushVoiceChannelNotice('Camera relay unavailable; voice call continues');
				}
			}
			callSessionManager.setFocus(directCallSessionKey(callerId));
		}

		const card = await lock.card(), out = liveSocket(socket);
		if (!out.connected) throw new Error('The connection to the server was lost');
		out.emit('call-answer', {
			callerId,
			isVideoCall,
			lock: card,
			// The agreed plan travels back to the caller, who follows it too.
			...(plan ? { route: plan.primary, fallback: plan.fallback } : {})
		});

		incomingCall.set(null);

		callOfflineNotice.set(null);
		return stream;
	} catch (error) {
		endDirectRoute();
		const out = liveSocket(socket);
		// Without a connection it rings on for the caller, and here again with the next one.
		if (out.connected) out.emit('call-reject', { callerId, ringId: ringing?.ringId, reason: 'could_not_answer' });
		console.error('Error answering call:', error);
		callOfflineNotice.set('Could not answer the call. Check your connection and try again.');
		handleMediaError(error as DOMException, 'answering');
		// The caller can have given up and rung once more while the question for the microphone was open.
		if (get(incomingCall)?.ringId === ringing?.ringId) incomingCall.set(null);
		activeCallSessionId.set(null);
		callSessionManager.unregister(directCallSessionKey(callerId));
		void disconnectWabidbChannel(callerId);
		groupCallRingingTargets.set([]);
		stopCallCamera();
		if (!inVoiceRoom()) {
			// Release the mic/camera acquired for the failed answer. Nulling the
			// store alone leaves the tracks live — the browser mic indicator
			// stays on and the raw capture session keeps the device open
			// (hot-mic leak, 2026-08-27 round 5).
			const leakedStream = get(localStream);
			leakedStream?.getTracks().forEach(track => track.stop());
			localStream.set(null);
			clearActiveAudioCaptureSession();
			isInCall.set(false);
			activeGroupCall.set(null);
			callMode.set(null);
		} else {
			callMode.set('channel');
			giveMicrophoneBack();
		}
		throw error;
	} finally {
		answersUnderWay--;
	}
}

/** Say no to the call that rang here. */
function decline(socket: Socket | null, ring: IncomingCall | null, callerId: string, { channelId, reason }: { channelId?: string; reason?: string }) {
	const ringId = ring?.userId === callerId && ring.channelId === channelId ? ring.ringId : undefined;
	// It can get lost: a connection that looks alive may be gone already. Then the next hello still lists the ring.
	noteDecline(groupMembership.realm(), ringId);
	liveSocket(socket)?.emit('call-reject', { callerId, channelId, ringId, reason });
}

export function rejectCall(socket: Socket | null, callerId: string, { channelId }: { channelId?: string } = {}) {
	const ring = get(incomingCall);
	if (channelId && groupCallRun?.channelId === channelId) {
		// It was answered here a moment ago. Leaving it takes the ring away.
		socket?.emit('group-call-leave', { channelId });
		revokeGroupCall(channelId);
	}
	decline(socket, ring, callerId, { channelId });
	incomingCall.set(null);
}

export function cancelOutgoingCall(socket: Socket | null) {
	outgoingRingDeadline.clear();
	const pending = get(outgoingCall);
	if (pending) {
		if (pending.scope === 'group' && pending.channelId) {
			socket?.emit('call-cancel', { channelId: pending.channelId });
		} else if (pending.targetUserId) {
			sayItIsOver(socket, 'call-cancel', { targetUserId: pending.targetUserId });
		}
	}
	endCall(socket);
}

export function handleIncomingCallCancelled(callerId: string, channelId?: string): void {
	// Another device of this person answered as well: two may be in a group call. The server says so
	// itself when the call is over before this answer arrives.
	if (channelId && groupCallRun?.channelId === channelId && groupCallRun.answers) return;
	if (channelId && groupCallRun?.channelId === channelId && !groupCallRun.established) {
		revokeGroupCall(channelId);
		return;
	}
	// Outgoing DM call that was rejected/cancelled/errored by the callee. The
	// caller holds an outgoingCall (not an incomingCall), so tear the pending
	// call down and release the local media captured at startCall time.
	const pendingOutgoing = get(outgoingCall);
	if (
		pendingOutgoing &&
		pendingOutgoing.scope !== 'group' &&
		pendingOutgoing.targetUserId === callerId
	) {
		outgoingRingDeadline.clear(pendingOutgoing.requestId);
		teardownCallSessionOnly();
		return;
	}

	const current = get(incomingCall);
	// A group call is named by its group: the server may name another person of the call, or a device.
	const mine = current && (channelId || current.channelId ? current.channelId === channelId : current.userId === callerId);
	if (mine) incomingCall.set(null);
}

export function markDirectCallRinging(targetUserId: string, requestId?: string): void {
	outgoingCall.update(pending => pending?.scope === 'direct' &&
		pending.targetUserId === targetUserId && pending.requestId === requestId
		? { ...pending, status: 'ringing' } : pending);
}

export function handleDirectCallFailure(targetUserId: string, reason: 'declined' | 'unavailable' | 'error', detail?: string): void {
	const pending = get(outgoingCall);
	const active = get(callMode) === 'direct' && get(activeCallSessionId) === directCallSessionKey(targetUserId);
	if (pending?.targetUserId !== targetUserId && !active) return;
	const name = pending?.username || targetUserId;
	outgoingRingDeadline.clear(pending?.requestId);
	teardownCallSessionOnly();
	callOfflineNotice.set(reason === 'declined' ? `${name} declined the call.`
		: reason === 'unavailable' ? `${name} disconnected before answering.`
		: detail || `Could not complete the call with ${name}.`);
}

export function handleGroupCallInviteCleared(data: { channelId: string; stableUserId: string }): void {
	const activeGroupId = get(activeGroupCall)?.id;
	const pendingChannelId = get(outgoingCall)?.channelId;
	if (data.channelId !== activeGroupId && data.channelId !== pendingChannelId) {
		return;
	}
	removeGroupCallRingingTarget(data.stableUserId);
	maybeDismissEmptyPendingGroupCall();
}

/**
 * Phase 2: per-call sound attribution. Each connected call gets a distinct
 * pitch slot and stereo pan, scaled by that session's own volume — a join in
 * a silenced call is silent; a join in the focused call is unmistakable.
 */
function sessionSoundOptionsFor(channelId?: string): CallSoundOptions | undefined {
	const sessions = callSessionManager.list();
	if (sessions.length === 0) return undefined;
	const session = channelId ? sessions.find((s) => s.id === channelId || s.channelId === channelId) : undefined;
	const target = session ?? sessions.find((s) => s.focus === 'focused') ?? sessions[0];
	const index = sessions.indexOf(target);
	const pan = sessions.length > 1 ? Math.max(-1, Math.min(1, (index / Math.max(1, sessions.length - 1)) * 1.6 - 0.8)) : undefined;
	return {
		sessionIndex: index,
		volumeScale: target.volume / 100,
		pan
	};
}

export function handleVoiceParticipantJoined(userId: string, username: string, channelId?: string): void {
	rememberVoiceParticipantLabel(userId, username);
	const connectedToChannel = !channelId || get(listeningVoiceChannels).includes(channelId);
	if (connectedToChannel) {
		wabidbSomebodyCame(channelId);
		playCallActionSound('join', sessionSoundOptionsFor(channelId));
		if (channelId) {
			callSessionManager.upsertParticipant(channelId, { userId, username });
		}
	}
	const label = resolveVoiceParticipantLabel(userId);
	if (label) {
		pushVoiceChannelNotice(`${label} joined voice`);
	}
}

/** `connection`: only this one of theirs is gone. They are still there with another one, and nobody is told anything. */
export function handleVoiceParticipantLeft(userId: string, channelId?: string, connection?: string): void {
	if (connection) return wabidbStopRemoteVideo(userId, channelId, connection);
	const connectedToChannel = !channelId || get(listeningVoiceChannels).includes(channelId);
	if (connectedToChannel) {
		playCallActionSound('leave', sessionSoundOptionsFor(channelId));
		if (channelId) {
			callSessionManager.removeParticipant(channelId, userId);
		}
		// Their relay video/screen envelopes stop with them — tear down the
		// receiver-side decoders/tiles too (server fires this on leave AND on
		// socket disconnect). Scoped to channels we actually listen to so a
		// user leaving one shared channel keeps their tiles in another.
		wabidbStopRemoteVideo(userId, channelId);
		// A screen from browser to browser ends here in both directions: theirs, and mine to them.
		// An altered app of somebody who was removed would keep it open.
		for (const [key, state] of peerConnections) {
			if (channelId && state.channelId === channelId && state.targetId === userId) cleanupPeerConnection(key);
		}
	}
	const label = resolveVoiceParticipantLabel(userId);
	if (label) {
		pushVoiceChannelNotice(`${label} left voice`);
	}
	voiceParticipantLabels.delete(userId);
}

export function handleRemoteDirectCallEnded(userId: string): void {
	// The caller went away while it rang here.
	const ringing = get(incomingCall);
	if (ringing && !ringing.channelId && ringing.userId === userId) incomingCall.set(null);
	const pending = get(outgoingCall);
	if (pending?.scope === 'direct' && pending.targetUserId === userId) {
		handleDirectCallFailure(userId, 'unavailable');
		return;
	}
	const isActiveDirectCall =
		get(callMode) === 'direct' &&
		get(activeCallSessionId) === directCallSessionKey(userId) &&
		(get(isInCall) || get(activeCalls).some((call) => call.userId === userId) || callParticipants.has(userId));

	// Their REC badge dies with the call (server clears on disconnect; this
	// covers an explicit end while their recorder entry lives on).
	removeDirectRecordingParticipant(userId);

	if (!isActiveDirectCall) {
		removeCall(userId);
		removeScreenShare(userId);
		wabidbStopRemoteVideo(userId);
		return;
	}

	playCallActionSound('leave', sessionSoundOptionsFor(directCallSessionKey(userId)));
	teardownCallSessionOnly();
	wabidbStopRemoteVideo(userId);
}

const nameOf = (userId: string): string => resolveVoiceParticipantLabel(userId) ?? personById([...get(users), ...get(serverMembers)], userId)?.username ?? '';

/** The server left this person out of the list of a voice room. */
function showInRoom(channelId: string, userId: string): void {
	if (get(voiceChannelMembers)[channelId]?.some((one) => one.userId === userId)) return;
	const username = nameOf(userId);
	_updateVoiceChannelMember(channelId, userId, username ? { username } : {});
	callSessionManager.upsertParticipant(channelId, { userId, username });
}

/** This person is on the screen of the group call from now on, also when their voice comes over the server
 *  and no connection of their own says so. */
function showInGroupCall(channelId: string, userId: string, username?: string): void {
	rememberVoiceParticipantLabel(userId, username);
	const name = nameOf(userId);
	const shown = callSessionManager.get(channelId)?.participants.find((one) => one.userId === userId);
	if (!shown || shown.username !== name) callSessionManager.upsertParticipant(channelId, { userId, username: name });
}

/** Something came from this person over the server: they were in the call before this side was. */
export function handleGroupCallPersonHeard(channelId: string, userId: string): void {
	const run = groupCallRun;
	if (!run || run.channelId !== channelId || !groupRunCurrent(run)) return;
	// The last sound of somebody who has just left can come after the word that they did.
	if (Date.now() - (run.leftAt.get(userId) ?? 0) < 5_000) return;
	showInGroupCall(channelId, userId);
}

export async function handleGroupCallParticipantJoined(
	socket: Socket,
	data: { channelId: string; channelName?: string; userId: string; username: string; stableUserId?: string }
): Promise<void> {
	const run = groupCallRun;
	if (!run || run.socket !== socket || run.channelId !== data.channelId || !groupRunCurrent(run)) return;
	const present = staysInCall(run, data.stableUserId || data.userId);
	try { await run.ready; checkGroupRun(run); } catch { return; }
	outgoingRingDeadline.clear(`group:${data.channelId}`);
	const pending = get(outgoingCall);
	const localDisplayName = pending?.localDisplayName || `${brandName} User`;
	const isSameActiveGroup = run.established;
	if (data.stableUserId) {
		removeGroupCallRingingTarget(data.stableUserId);
	}

	if (!isSameActiveGroup) {
		const entering = establishOwnedGroupCall(
			run,
			data.channelName || pending?.channelName || pending?.username || data.channelId,
			localDisplayName,
			pending?.channelId === data.channelId
		);
		if (present()) showInGroupCall(data.channelId, data.stableUserId || data.userId, data.username);
		await entering;
	} else {
		if (present()) showInGroupCall(data.channelId, data.stableUserId || data.userId, data.username);
		handleVoiceParticipantJoined(data.userId, data.username);
	}

	if (get(sfuMediaActive)) {
		return;
	}

	checkGroupRun(run);
	if (!present()) return;
	await createCallOffer(socket, data.userId, data.username, {
		channelId: data.channelId, forceTransport: 'p2p', stillWanted: () => groupRunCurrent(run) && present()
	});
}

export function handleGroupCallParticipantLeft(data: { channelId: string; userId: string }): void {
	const run = groupCallRun?.channelId === data.channelId ? groupCallRun : null;
	run?.departures.set(data.userId, (run.departures.get(data.userId) ?? 0) + 1);
	run?.leftAt.set(data.userId, Date.now());
	if (get(activeGroupCall)?.id !== data.channelId) {
		return;
	}
	wabidbStopRemoteVideo(data.userId, data.channelId);
	wabidbForget(data.userId, data.channelId);
	callSessionManager.removeParticipant(data.channelId, data.userId);
	for (const [key, state] of peerConnections) {
		if (state.targetId === data.userId && state.channelId === data.channelId) cleanupPeerConnection(key);
	}
}

export function stopGroupCallRingingTarget(socket: Socket, stableUserId: string): void {
	const groupId = get(activeGroupCall)?.id || get(outgoingCall)?.channelId;
	if (!groupId || !stableUserId) return;
	removeGroupCallRingingTarget(stableUserId);
	socket.emit('group-call-stop-ringing', {
		channelId: groupId,
		targetUserId: stableUserId
	});
	maybeDismissEmptyPendingGroupCall();
}

/** `socket` is null while the app makes a new connection: the call ends here all the same. */
export function endCall(socket: Socket | null) {
	outgoingRingDeadline.clear();
	const groupId = groupCallRun?.channelId ?? get(activeGroupCall)?.id;
	if (groupId) {
		if (socket?.connected) socket.emit('group-call-leave', { channelId: groupId });
		revokeGroupCall(groupId);
		playCallActionSound('leave');
		return;
	}
	playCallActionSound('leave');
	const endingMode = get(callMode);
	const endingVoiceChannelId = activeVoiceChannelId;
	const endingListeningChannels = get(listeningVoiceChannels);
	const endingGroupCall = get(activeGroupCall);
	const endingCallSessionId = get(activeCallSessionId);
	const participantIds = new Set<string>(callParticipants);

	peerConnections.forEach((state) => {
		if (state.type === 'call') {
			participantIds.add(state.targetId);
		}
	});
	if (endingMode === 'direct' && endingCallSessionId?.startsWith('direct:')) {
		participantIds.add(endingCallSessionId.slice('direct:'.length));
		wabidbSayGone(endingCallSessionId.slice('direct:'.length));
	}

	// If this is a channel voice call, explicitly leave/unsubscribe server-side.
	if (endingMode === 'channel') {
		if (endingVoiceChannelId) {
			socket?.emit('voice-channel-leave', { channelId: endingVoiceChannelId });
		}
		for (const channelId of endingListeningChannels) {
			socket?.emit('voice-channel-unsubscribe', { channelId });
		}
	} else if (endingMode === 'group' && endingGroupCall?.id && get(isInCall)) {
		socket?.emit('group-call-leave', { channelId: endingGroupCall.id });
		// Leaving the group call on a channel must also leave that channel
		// server-side (primary or listen-only). Otherwise the roster chip stays
		// stuck for every other client, with no UI affordance left to remove it.
		if (endingVoiceChannelId === endingGroupCall.id || endingListeningChannels.includes(endingGroupCall.id)) {
			socket?.emit('voice-channel-leave', { channelId: endingGroupCall.id });
			socket?.emit('voice-channel-unsubscribe', { channelId: endingGroupCall.id });
		}
	}

	// Only notify the server when a peer-targeted call session exists.
	// This avoids broadcasting a fake "call ended" event when an outgoing
	// call never connected or was rejected before peer negotiation started.
	if ((endingMode === 'channel' || participantIds.size > 0) && endingMode !== 'group') {
		sayItIsOver(socket, 'call-end', {
			participants: Array.from(participantIds)
		});
	}

	// Multi-call: ending a DM/group call keeps the distinct voice channels alive
	// that this person is in or listens to (TeamSpeak style). If the call's channel
	// IS the voice channel (e.g. a group call on a voice channel), tear down
	// everything as before.
	const groupCallChannelId = endingMode === 'group' ? endingGroupCall?.id : null;
	const voiceChannelIsSameAsCall = endingVoiceChannelId != null && endingVoiceChannelId === groupCallChannelId;
	if (endingCallSessionId && !voiceChannelIsSameAsCall) {
		teardownCallSessionOnly();
		return;
	}

	finalizeLocalCallEndState();
}

// ============================================================================
// Audio/Video Controls
// ============================================================================

/** The server's relay does not let in somebody staff deafened: say that, not "connection failed". */
function deafenedByStaffReason(channelId: string): string {
	const admission = getVoiceAdmission(channelId);
	return admission?.serverDeafened ? voiceRestrictionText(channelId, admission, get(_)) : '';
}

/** Why the microphone would reach nobody in the room it goes to; '' when it can be switched on. */
function microphoneBlockedReason(): string {
	const room = activeVoiceChannelId;
	// A direct or group call has the microphone, and staff rules of a voice room do not apply there.
	if (!room || get(activeCallSessionId) || groupCallRun) return '';
	const admission = getVoiceAdmission(room);
	// A timeout ends by itself; the server decides then, so the button stays usable.
	if (!admission || admission.listenOnlyReason === 'timeout' || !voiceAdmissionBlocksMicrophone(room)) return '';
	return voiceRestrictionText(room, admission, get(_));
}

export function toggleMute() {
	const nextMuted = !get(isMuted);
	if (!nextMuted) {
		const reason = microphoneBlockedReason();
		if (reason) { showToast(reason, 'info'); return; }
	}
	setMutedByRoom(false);
	isMuted.set(nextMuted);
	if (nextMuted) {
		isLocalSpeaking.set(false);
	}
	emitVoiceSelfState();
	void syncLocalAudioState();
	playCallActionSound(nextMuted ? 'mute' : 'unmute');
}

export async function applyCurrentAudioProcessingToLocalTrack(): Promise<void> {
	try { await replaceLocalAudioProcessing(); }
	catch (error) {
		if (error instanceof DOMException && error.name === 'AbortError') return;
		const current = getActiveAudioCaptureSession();
		if (current) audioProcessingRuntimeStatus.update(status => ({ ...status, effective: current.mode }));
		console.error('[Calling] Microphone replacement failed:', error);
		pushVoiceChannelNotice('Could not change microphone processing — current input retained');
	}
}

async function replaceLocalAudioProcessing(): Promise<void> {
	const stream = get(localStream);
	if (!stream) return;
	const existingAudioTrack = stream.getAudioTracks()[0];
	// One that was unplugged has ended, and the call still wants a microphone.
	if (!existingAudioTrack || (existingAudioTrack.readyState !== 'live' && !getActiveAudioCaptureSession())) return;

	const nextSession = await prepareActiveAudioCaptureSession(session => {
		if (get(localStream) !== stream) throw new DOMException('Call ended during microphone replacement', 'AbortError');
		stream.addTrack(session.outputTrack);
		stream.removeTrack(existingAudioTrack);
		applyLocalTrackPreferences(stream);
		startLocalSpeakingMonitor(stream);
	}, true);
	// A leave/new replacement can run before this continuation resumes.
	if (getActiveAudioCaptureSession() !== nextSession || get(localStream) !== stream) return;
	existingAudioTrack.stop();

	const tasks: Promise<unknown>[] = [];
	tasks.push(syncWabidbCapture(shouldSendAudioToChannel));
	peerConnections.forEach((state) => {
		if (state.type !== 'call') return;
		const sender = microphoneOf(state.pc);
		if (!sender) return;
		tasks.push(replacePeerMicrophone(sender, nextSession.outputTrack));
		tasks.push(optimizeSender(sender, state.pc, 'audio'));
	});
	const results = await Promise.allSettled(tasks);
	if (results.some(result => result.status === 'rejected')) {
		console.warn('[WebRTC] Audio mode switched locally, but one or more peer senders failed to update.');
		pushVoiceChannelNotice('Microphone changed locally, but some peer connections could not update');
	}
	void syncLocalAudioState();
}

export function toggleDeafen(socket?: Socket) {
	const currentlyDeafened = get(isDeafened);
	const newDeafened = !currentlyDeafened;
	isDeafened.set(newDeafened);
	playCallActionSound(currentlyDeafened ? 'undeafen' : 'deafen');

	if (!currentlyDeafened) {
		// Becoming deafened - also mute self
		setMutedByRoom(false);
		isMuted.set(true);
		isLocalSpeaking.set(false);
	}
	emitVoiceSelfState();
	// Note: Actual deafen (muting remote audio) is handled in the UI component
	// by setting audio elements to muted based on isDeafened store
	void syncLocalAudioState();
	syncSpatialAudioGraph();
}

/**
 * Client-authority self mute/deafen mirror. Emits `voice-self-state` so the
 * server roster (every shared channel this socket occupies) reflects our chip
 * state for other members' tiles. Best-effort: no socket / not connected is a
 * silent no-op.
 */
function emitVoiceSelfState(): void {
	try {
		const sock = getSocket?.() ?? null;
		if (!sock) return;
		sock.emit('voice-self-state', {
			muted: get(isMuted) || Boolean(keptRoomMute()?.muted),
			deafened: get(isDeafened)
		});
	} catch {
		/* best-effort only */
	}
}

/**
 * The camera is just being switched on or off, or another one takes over. `promise`: whether the one that was asked for came.
 * `hide` is there while another one takes over and "off" still counts: it takes the picture away from everybody at once.
 */
type CameraRun = { scope: CallMediaScope; stream: MediaStream | null; promise: Promise<boolean>; hide?: () => void };
let cameraRun: CameraRun | null = null;
/** The one of this call. The next call with the same person has another stream: what is left over from the last one is not its own. */
const cameraRunning = () => (cameraRun?.scope.current() && cameraRun.stream === get(localStream) ? cameraRun : null);

/** Camera on or off. A second click while it is being opened asks for nothing new: it gets the same promise. */
export function toggleVideo(socket?: Socket): Promise<boolean> {
	const running = cameraRunning();
	// While another one is being opened "off" counts at once. The new one comes when it is "on" again by then.
	if (running?.hide) {
		isVideoOff.update((off) => !off);
		if (get(isVideoOff)) running.hide();
	}
	return running?.promise ?? switchCamera(socket);
}

/** The camera on or off. With `wish` it is on, and another one takes over: false when that one did not come. */
function switchCamera(socket?: Socket, wish?: CameraWish): Promise<boolean> {
	const scope = captureCallMediaScope();
	if (!scope?.current()) return Promise.resolve(false);
	const groupOwner = groupCallRun;
	const stream = get(localStream);
	// This call, not the next one with the same person.
	const mine = () => scope.current() && get(localStream) === stream;
	const unwanted = () => Boolean(wish) && get(isVideoOff);
	const cameraPeers = () => [...peerConnections].filter(([, state]) => state.type === 'call' &&
		(scope.channelId ? state.channelId === scope.channelId : state.targetId === scope.peerUserId && !state.channelId));
	const apply = (camera: MediaStreamTrack | null, peers = cameraPeers()) => Promise.all(peers.map(([key]) => applyCamera(key, socket, mine, camera, stream!)));
	const run: CameraRun = { scope, stream, promise: Promise.resolve(false), hide: wish && (() => {}) };
	run.promise = (async () => {
		let captured: MediaStream | null = null, stopRelay = () => {};
		/** What the browser opened is let go. Without a camera the button does not say "on", also when the call has lost its connection meanwhile. */
		const letGo = () => {
			for (const track of captured?.getTracks() ?? []) { stream?.removeTrack(track); track.stop(); }
			if (get(localStream) !== stream || stream?.getVideoTracks().length) return;
			stopRelay();
			isVideoOff.set(true);
		};
		const letGoOfAll = () => { for (const track of stream?.getVideoTracks() ?? []) { stream?.removeTrack(track); track.stop(); } };
		const goOff = async () => {
			run.hide = undefined;
			letGoOfAll();
			letGo();
			if (stream) await apply(null);
		};
		try {
			const room = getLivekitRoom();
			if (room && get(sfuMediaActive) && getLivekitChannelId() === scope.channelId) {
				if (wish) return false; // LiveKit has the camera
				const off = !get(isVideoOff);
				if (off) letGoOfAll(); // a video call began with one of our own
				await room.localParticipant.setCameraEnabled(!off);
				if (scope.current() && getLivekitRoom() === room) isVideoOff.set(off);
				return true;
			}
			if (!stream) return false;
			const { wabidbReleaseCamera, wabidbStartVideo, wabidbStopVideoSource, wabidbVideoTransportLive } = await import('./callingWabidb');
			if (!mine()) { if (unwanted()) letGoOfAll(); return false; }
			const destination = scope.channelId ?? scope.peerUserId;
			stopRelay = () => wabidbStopVideoSource('camera', destination);
			let before: string | undefined;
			if (wish) {
				if (unwanted()) { await goOff(); return true; }
				before = stream.getVideoTracks()[0]?.getSettings().deviceId;
				// A phone opens only one camera at a time.
				wabidbReleaseCamera(destination);
				for (const track of stream.getVideoTracks()) { stream.removeTrack(track); track.stop(); }
				run.hide = () => { stopRelay(); void apply(null).catch(() => undefined); };
			} else if (!get(isVideoOff)) {
				await goOff();
				return true;
			}
			captured = await openCamera(wish ?? cameraWishes.get(stream), before);
			if (run.hide) run.hide = () => {}; // looked at below, when everybody has the new one
			if (!mine()) { letGo(); return false; }
			if (unwanted()) { await goOff(); return true; }
			const camera = captured.getVideoTracks()[0];
			if (!camera) throw new Error('Camera did not produce a video track');
			stream.addTrack(camera);
			if (groupOwner && groupCallRun === groupOwner) groupOwner.cameraTracks.add(camera);
			if (wabidbVideoTransportLive(destination)) {
				const relayStream = new MediaStream([camera.clone()]);
				if (!await wabidbStartVideo('camera', relayStream, destination, scope.current) && !unwanted()) throw new Error('Camera relay could not start');
				// Some of a group got the camera before over a connection of their own, and look there for it. It is out already,
				// so neither the button nor anybody else waits for one of those, or loses the camera when one refuses it.
				for (const peer of cameraPeers().filter(([, state]) => carriesCamera(state))) {
					void apply(camera, [peer]).catch((error) => console.warn('[Calling] A connection of its own did not take the camera:', error));
				}
			} else {
				if (!wish) isVideoOff.set(false); // before the connections change: one that is made anew meanwhile takes the camera along
				await apply(camera);
			}
			if (!mine()) { letGo(); return false; }
			if (unwanted() || camera.readyState === 'ended') { await goOff(); return true; }
			run.hide = undefined;
			isVideoOff.set(false);
			cameraCame();
			if (!wish) return true;
			const settings: Record<string, unknown> = { ...camera.getSettings() };
			const came = Object.entries(wish).every(([what, { exact }]) => settings[what] === exact);
			if (came) cameraWishes.set(stream, wish); // it stays the one of this call
			return came;
		} catch (error) {
			run.hide = undefined;
			letGo();
			if (mine()) {
				// Some of a group may have got it already: take it back there, and say so.
				if (stream && get(isVideoOff)) await apply(null).catch(() => undefined);
				console.error('[Calling] Camera toggle failed:', error);
				// LiveKit opens the camera itself, and its error does not say which device it was.
				handleMediaError(Object.assign(error as DOMException, { device: 'camera' }), 'starting', true);
			}
			return false;
		}
	})();
	cameraRun = run;
	void run.promise.finally(() => { if (cameraRun === run) cameraRun = null; });
	return run.promise;
}

/** Another camera for this call: at once when it is on, otherwise when it goes on. False when it did not start and the one before goes on. */
export async function changeCamera(wish: CameraWish): Promise<boolean> {
	const stream = get(localStream), scope = captureCallMediaScope();
	// Then what became of it is no matter for the next call.
	const over = () => !scope?.current() || get(localStream) !== stream;
	for (let running; (running = cameraRunning());) await running.promise; // it may just be starting
	if (!stream || over()) return true;
	if (!get(isVideoOff) && stream.getVideoTracks().length) return await switchCamera(getSocket() ?? undefined, wish) || over();
	cameraWishes.set(stream, wish);
	return true;
}

/** The camera on the other side of the phone. */
export async function turnCamera(): Promise<void> {
	const before = get(cameraFacing);
	if (!before || cameraRunning()) return; // a second press while it turns is not one back
	if (await changeCamera({ facingMode: { exact: before === 'environment' ? 'user' : 'environment' } })) return;
	const inUse = get(localStream)?.getVideoTracks()[0];
	if (!inUse) return; // none starts any more, and that was said
	const cameras = (await navigator.mediaDevices.enumerateDevices()).filter(({ kind }) => kind === 'videoinput');
	showToast(get(_)(cameras.length > 1 ? 'calls.camera_not_started' : 'calls.no_other_camera', { values: { name: inUse.label || get(_)('calls.camera') } }), 'info');
}

// ============================================================================
// WebRTC Signaling Handlers (called from socket.ts)
// ============================================================================

export async function createCallOffer(
	socket: Socket,
	targetId: string,
	username: string = '',
	options?: { channelId?: string; forceTransport?: 'p2p'; stillWanted?: () => boolean; plan?: DirectRoutePlan; lock?: string | null }
) {
	const access = options?.channelId ? captureGroupAccess(options.channelId) : () => true;
	const socketId = socket.id;
	// The same call, not only the same person: they may hang up and call again while this waits.
	const owned = get(localStream);
	const wanted = () => access() && socket.connected && socket.id === socketId && (!options?.stillWanted || options.stillWanted()) &&
		(Boolean(options?.channelId) || (directCallCurrent(targetId) && get(localStream) === owned));
	const check = () => { if (!wanted()) throw new DOMException('Call offer cancelled', 'AbortError'); };
	check();
	// A direct call whose two sides agreed a plan follows it: the plan's
	// primary route replaces this device's own setting. Group and channel
	// offers are never negotiated here.
	const plan = options?.channelId ? undefined : options?.plan;
	if (plan) beginDirectRoute(socket, targetId, plan, username || `${brandName} User`);
	// What their device said with the answer. Before anything goes out, so that it goes out locked, or openly and the screen says so.
	if (!options?.channelId) await lockFor(targetId).met(options?.lock);
	check();
	// Check if wabidb relay is the active transport — if so, skip P2P/WebRTC
	// offer creation entirely and connect the wabidb media relay with the
	// peer's stable user ID for a deterministic shared session.
	// forceTransport is the watchdog/swap escape hatch: the p2p rebuild MUST
	// produce WebRTC offers even while the stored mode still routes to wabidb
	// (previously the early-return reconnected the dying relay instead).
	const activeTransport = options?.forceTransport ?? plan?.primary ?? (await resolveActiveTransport(options?.channelId));
	check();
	let relayAudioReady = false;
	if (activeTransport === 'wabidb') {
		// Channel/group relays are owned by admission, not by a peer offer.
		// Using targetId here creates a second, unrelated DM relay.
		if (options?.channelId) return;
		try {
			await connectWabidbCall(
				socket,
				targetId || 'direct-call',
				username || `${brandName} User`,
				undefined,
				targetId,
			);
			relayAudioReady = true;
			callSessionManager.markConnected(directCallSessionKey(targetId), 'wabidb');
			console.log('[Wabidb] Direct call using wabiDB relay for target:', targetId);
			const cameraTracks = get(localStream)?.getVideoTracks() ?? [];
			if (get(isVideoOff) || cameraTracks.length === 0) return;
			if (wabidbVideoTransportLive(targetId)) {
				const camera = new MediaStream(cameraTracks.map(track => track.clone()));
				const cameraStarted = await wabidbStartVideo('camera', camera, targetId, wanted).catch(error => {
					console.warn('[Calling] Direct camera relay failed:', error);
					return false;
				});
				if (cameraStarted) return;
			}
			// The peer may lack the relay video decoder. Try P2P camera while
			// keeping the already connected audio relay alive.
		} catch (err) {
			relayAudioReady = false;
			console.warn('[Calling] wabiDB direct relay failed, falling back to P2P:', err);
			check();
			await disconnectWabidbChannel(targetId || 'direct-call');
			// A server-first plan that continues on its direct fallback: the
			// badge must stop naming the server.
			if (plan?.fallback === 'p2p' && directRoutes.relayFailed(targetId)) noteDirectRoute('p2p', true, 'fallback_p2p_after_wabidb');
		}
	}

	if (!options?.channelId && !directConnectionsAllowed(targetId)) {
		// Server-only (by the agreed plan, or by this device's own setting in an
		// un-negotiated call): never open a direct connection, for audio or for
		// a camera the relay could not carry.
		if (!relayAudioReady) throw new Error('The server relay is unavailable and this call does not allow a direct connection');
		const stream = get(localStream);
		for (const track of stream?.getVideoTracks() ?? []) { stream?.removeTrack(track); track.stop(); }
		isVideoOff.set(true);
		pushVoiceChannelNotice('Camera relay unavailable; voice call continues');
		return;
	}

	try {
	await prefetchTurnCredentials().catch((err) => {
		console.warn('[Calling] TURN prefetch failed, continuing without TURN', err);
	});
	check();
	// Re-check after TURN prefetch: another channel preparation may have
	// acquired this peer while we awaited credentials.
	const currentPeer = peerConnections.get(getConnectionKey(targetId, 'call'));
	if (currentPeer && currentPeer.channelId !== options?.channelId && currentPeer.pc.connectionState !== 'closed') {
		throw new Error('P2P peer belongs to another call');
	}
	const key = getConnectionKey(targetId, 'call');
	return await callSignals.run(key, async () => {
	check();
	const pc = createPeerConnection(targetId, username, 'call', socket, { channelId: options?.channelId });
	const state = peerConnections.get(key)!;
	try {
		await whileOpen(state, async () => {
			const stream = get(localStream);
			for (const track of stream?.getTracks() ?? []) {
				check();
				if (track.kind === 'video' && !cameraBelongsToPeer(options?.channelId, targetId)) continue;
				await addTrackWithOptimizations(pc, track, stream!);
				if (track.kind === 'video') state.camera = track;
			}
			gateVoice(state);
			const made = await makeOffer(state), offer = made && await signed(options?.channelId, targetId, 'call-offer', made);
			if (!offer || peerConnections.get(key) !== state || !wanted()) throw new DOMException('P2P offer superseded or call ended', 'AbortError');
			socket.emit('call-offer', { offer, targetId, channelId: options?.channelId });
		});
	} catch (err) {
		if (!(err instanceof DOMException && err.name === 'AbortError')) console.error('[WebRTC] Failed to create call offer:', err);
		if (peerConnections.get(key) === state) cleanupPeerConnection(key);
		throw err;
	}
	return pc;
	});
	} catch (error) {
		// A direct-first plan with a server fallback does not end on a failed
		// offer: hand it to the tracker, which tells the peer and moves both to
		// the relay.
		if (plan?.primary === 'p2p' && plan.fallback === 'wabidb' && wanted() &&
			!(error instanceof DOMException && error.name === 'AbortError')) {
			console.warn('[Calling] Direct offer failed; falling back to the server relay:', error);
			directRoutes.directFailed(targetId);
			return;
		}
		if (!relayAudioReady || !wanted()) throw error;
		console.warn('[Calling] Optional direct camera connection failed:', error);
		const stream = get(localStream);
		for (const track of stream?.getVideoTracks() ?? []) {
			stream?.removeTrack(track);
			track.stop();
		}
		isVideoOff.set(true);
		pushVoiceChannelNotice('Camera could not connect; voice call continues');
		return;
	}
}

export async function handleCallOffer(
	socket: Socket,
	senderId: string,
	username: string,
	offer: CallDescription,
	channelId?: string | null
) {
	// The server writes null for a direct call. Kept as null, it would differ from the undefined of
	// everything else about that call, and each of the caller's network addresses would be thrown away.
	channelId ||= undefined;
	const access = channelId ? captureGroupAccess(channelId) : () => true;
	const run = channelId && groupMembership.tracks(channelId) ? groupCallRun : null;
	let present = () => true;
	if (channelId && groupMembership.tracks(channelId)) {
		if (!run || run.channelId !== channelId || !groupRunCurrent(run)) return;
		present = staysInCall(run, senderId);
		try { await run.ready; } catch { return; }
		if (present() && groupRunCurrent(run)) showInGroupCall(channelId, senderId, username);
	}
	const socketId = socket.id;
	// An offer that waited for its turn must not be answered in the next call with the same person.
	const owned = get(localStream);
	const wanted = () => access() && socket.connected && socket.id === socketId && (!run || groupRunCurrent(run)) && present() &&
		(Boolean(channelId) || (directCallCurrent(senderId) && get(localStream) === owned));
	if (!wanted()) return;
	// A negotiated direct call answers a direct offer only where its plan
	// allows one. Answering would hand this device's network addresses to the
	// other side, which a server-only plan promises not to do.
	if (!channelId && !answersDirectCallOffer(senderId)) {
		console.warn('[Calling] Ignored a direct call offer: this call is not on a direct route');
		// No plan means the other app skipped the handshake, so nothing told it
		// why. Say it here: otherwise this side just hears silence.
		if (!directRoutes.planFor(senderId) && directCallCurrent(senderId)) {
			pushVoiceChannelNotice(hasPeerConnection()
				? 'The other app asked for a direct connection, and your Call route is Through this server only.'
				: 'The other app asked for a direct connection, which this app cannot make.');
		}
		return;
	}
	const key = getConnectionKey(senderId, 'call');
	await callSignals.run(key, async () => {
		// The call may have ended, or moved to the server, while the offer waited for its turn.
		if (!wanted() || (!channelId && !answersDirectCallOffer(senderId))) return;
		if (!await taken(channelId, senderId, 'call-offer', offer) || !wanted() || (!channelId && !answersDirectCallOffer(senderId))) return;
		const existing = peerConnections.get(key);
		const open = existing && existing.pc.connectionState !== 'closed';
		if (open && existing.channelId !== channelId) return;
		if (offer.word) {
			if (!open || !existing.keepsConnection) return;
			hear(existing, offer);
			heed(senderId);
			if (existing.answersOffer || !offer.word.wantsOffer) return;
			if (offer.camera) expectCamera(existing.pc);
			await whileOpen(existing, () => tellPeer(key, existing, socket, { offer: true, iceRestart: offer.word!.newPath }));
			return;
		}
		if (open && !existing.answersOffer && !channelId) {
			// The side that placed a direct call keeps its connection and makes the offers. Only an older
			// app sends one here. It drops the answer it would get, but for an offer of ours it builds its
			// connection anew, with its camera. So it gets one, unless one is under way.
			if (existing.keepsConnection || existing.pc.signalingState !== 'stable') return;
			expectCamera(existing.pc);
			await whileOpen(existing, () => tellPeer(key, existing, socket, { offer: true }));
			return;
		}
		if (open && changesConnection(existing, offer)) {
			try {
				const answer = await whileOpen(existing, async () => {
					await acceptOffer(existing, offer);
					if (existing.camera) await putCamera(existing, existing.camera, get(localStream) ?? new MediaStream([existing.camera]));
					return signed(channelId, senderId, 'call-answer-sdp', await makeAnswer(existing));
				});
				if (peerConnections.get(key) !== existing || !wanted()) return;
				heed(senderId);
				socket.emit('call-answer-sdp', { answer, targetId: senderId, channelId });
				return;
			} catch (error) {
				console.warn('[WebRTC] Could not change the connection in place:', error);
				if (peerConnections.get(key) !== existing) return;
				// This side can still start anew: the other one takes the answer of a new connection.
			}
		}
		// Inside the turn: the addresses that follow this offer must not overtake it.
		await prefetchTurnCredentials().catch((err) => {
			console.warn('[Calling] TURN prefetch failed, continuing without TURN', err);
		});
		if (wanted()) await answerWithNewConnection(socket, key, senderId, username, offer, channelId, wanted);
	}).catch(error => { if (!(error instanceof DOMException && error.name === 'AbortError')) throw error; });
}

async function answerWithNewConnection(
	socket: Socket, key: string, senderId: string, username: string, offer: CallDescription, channelId: string | undefined, wanted: () => boolean
): Promise<void> {
	const pc = createPeerConnection(senderId, username, 'call', socket, { channelId });
	const state = peerConnections.get(key)!;
	state.answersOffer = true;
	const check = () => { if (!wanted() || peerConnections.get(key) !== state) throw new DOMException('Call answer superseded', 'AbortError'); };
	try {
		await whileOpen(state, async () => {
			const stream = get(localStream);
			for (const track of stream?.getTracks() ?? []) {
				check();
				if (track.kind === 'video' && !cameraBelongsToPeer(channelId, senderId)) continue;
				await addTrackWithOptimizations(pc, track, stream!);
				if (track.kind === 'video') state.camera = track;
			}
			gateVoice(state);
			await acceptOffer(state, offer);
			check();
			heed(senderId);
			state.hasRemoteDescription = true;
			await flushIceCandidateQueue(key);
			const answer = await signed(channelId, senderId, 'call-answer-sdp', await makeAnswer(state));
			check();
			socket.emit('call-answer-sdp', { answer, targetId: senderId, channelId });
		});
	} catch (err) {
		if (!(err instanceof DOMException && err.name === 'AbortError')) console.error('[WebRTC] Failed to handle call offer:', err);
		if (peerConnections.get(key) === state) cleanupPeerConnection(key);
	}
}

export async function handleCallAnswer(senderId: string, answer: CallDescription, channelId?: string) {
	const key = getConnectionKey(senderId, 'call');
	const scope = captureIncomingMediaScope(channelId, senderId);
	const asked = peerConnections.get(key);
	await callSignals.run(key, async () => {
		const state = peerConnections.get(key);
		if (!state || state !== asked || state.channelId !== channelId || !scope?.current()) {
			console.warn(`[WebRTC] No peer connection for call answer from ${senderId}`);
			return;
		}
		if (!await taken(channelId, senderId, 'call-answer-sdp', answer)) return;
		try {
			await whileOpen(state, async () => {
				if (!await acceptAnswer(state, answer) || peerConnections.get(key) !== state || !scope.current()) return;
				clearTimeout(state.answerTimer);
				heed(senderId);
				state.hasRemoteDescription = true;
				await flushIceCandidateQueue(key);
				const socket = getSocket();
				if (socket) await tellWhatWaited(key, state, socket);
			});
		} catch (err) {
			if (peerConnections.get(key) === state) console.error(`[WebRTC] Failed to set remote description:`, err);
		}
	});
}

export async function handleCallIceCandidate(senderId: string, candidate: RTCIceCandidateInit, channelId?: string) {
	const key = getConnectionKey(senderId, 'call');
	const scope = captureIncomingMediaScope(channelId, senderId);
	if (!scope?.current()) return;
	// In turn: an address can belong to an offer that is still being taken in.
	await callSignals.run(key, () => queuePendingIceCandidate(peerConnections, key, candidate,
		state => scope.current() && state.channelId === channelId));
}

// ============================================================================
// Cleanup Functions
// ============================================================================

export function removeCall(userId: string) {
	cleanupPeerConnection(getConnectionKey(userId, 'call'));
}

export function removeScreenShare(userId: string, channelId?: string, requestId?: string) {
	const key = getConnectionKey(userId, 'screen-in');
	const state = peerConnections.get(key);
	if (state && (channelId === undefined || state.channelId === channelId) &&
		(requestId === undefined || state.mediaRequestId === requestId)) cleanupPeerConnection(key);
}

export function cleanupAllConnections() {
	endDirectRoute();
	if (groupCallRun) revokeGroupCall(groupCallRun.channelId);
	endChannelLocks();
	// Stop all local media
	const stream = get(localStream);
	if (stream) {
		stream.getTracks().forEach(track => track.stop());
		localStream.set(null);
	}
	clearActiveAudioCaptureSession();

	stopScreenShare(null);

	// Close all peer connections
	peerConnections.forEach((state) => {
		stopNegotiating(state);
		forgetTroubles(state);
		releasePeerMicrophones(state.pc);
		releasePeerAudioReceivers(state.pc);
		try {
			state.pc.close();
		} catch (e) {
			// Ignore
		}
	});

	peerConnections.clear();
	for (const timerId of remoteVideoMuteDebounceTimers.values()) {
		clearTimeout(timerId);
	}
	remoteVideoMuteDebounceTimers.clear();
	callParticipants.clear();
	voiceParticipantLabels.clear();
	activeVoiceChannelId = null;
	listeningVoiceChannels.set([]);
	stopAllRemoteSpeakingMonitors();
	stopLocalSpeakingMonitor();
	stopPerformanceGuard();
	clearAudioPerformanceFallbackOverride();
	disposeSpatialAudioEngine();
	spatialFallbackNoticeShown = false;

	// Reset all stores
	activeCalls.set([]);
	screenShares.set([]);
	incomingCall.set(null);
	outgoingCall.set(null);
	groupCallRingingTargets.set([]);
	isInCall.set(false);
	isSharing.set(false);
	keepRoomMute(null);
	isMuted.set(false);
	isDeafened.set(false);
	isVideoOff.set(false);
	isLocalSpeaking.set(false);
	channelCallPanelOpen.set(false);
	activeVoiceChannel.set(null);
	activeGroupCall.set(null);
	activeCallSessionId.set(null);
	callMode.set(null);
	connectionState.set('idle');
	spatialAudioRuntimeStatus.update((state) => ({
		...state,
		active: false,
		effectiveMode: 'off',
		fallbackReason: null
	}));
	void disconnectLivekitSfu();
}

/**
 * Signed out, banned, or the sign-in ended: nobody is left who could hang up, so every call ends here,
 * and the microphone, the camera and each connection to another person with it.
 */
function endCallsWithSession(server: string): void {
	if (normalizeServerUrl(server) !== normalizeServerUrl(getServerUrl())) return;
	const socket = getSocket();
	for (const channelId of new Set([...pendingVoiceJoins.keys(), ...voiceRecoveries.keys()])) cancelVoiceJoin(null, channelId);
	if (socket) {
		stopScreenShare(socket);
		if (get(outgoingCall)) cancelOutgoingCall(socket);
		else if (get(activeCallSessionId) || get(isInCall)) endCall(socket);
	}
	finalizeLocalCallEndState();
	cleanupAllConnections();
}
onAuthSessionCleared(endCallsWithSession);

export function openChannelCallPanel(): void {
	channelCallPanelOpen.set(true);
}

/**
 * Remote screen-share presentation (2026-08-27 report: "no confirmation at
 * all to the user"). Called from the `screen-share-started` socket handler
 * for every AUDIENCE member: visible notice + auto-open of the embedded call
 * panel (honoring an explicit user dismissal for this call). The sharer also
 * receives the event (server emits to sender + audience) — filtered here.
 */
export function presentRemoteScreenShare(sharerStableId: string, username?: string): void {
	const selfDbId = callAccountId();
	const selfStableId = selfDbId != null ? `user-${selfDbId}` : getStoredUsername() || null;
	if (sharerStableId === selfStableId) return;
	const label = username || sharerStableId.replace(/^user-/, '');
	pushVoiceChannelNotice(`${label} started sharing their screen`);
	if (!callPanelDismissedByUser) {
		channelCallPanelOpen.set(true);
	}
}

// Auto-spawn contract (decision 2026-08-26): joining any call auto-opens the
// embedded call panel and leaving auto-dissolves it. An explicit user
// minimize/dismiss keeps it closed for the remainder of THAT call; every new
// join resets the dismissal. Teardown paths keep using plain set(false) —
// only user intent goes through dismissChannelCallPanel.
let callPanelDismissedByUser = false;
/** Whether the panel showed the voice room when a private or group call came on top of it. */
let roomPanelWasOpen = false;

export function dismissChannelCallPanel(): void {
	callPanelDismissedByUser = true;
	channelCallPanelOpen.set(false);
}

/** Somebody joined a voice room, or a private or group `call` begins: one that began as a video call shows its `pictures` as soon as somebody has `answered` (2027-01-01). */
function autoOpenChannelCallPanel(call?: { pictures: boolean; answered: boolean }): void {
	// 2026-08-27: channel joins must NOT force a call surface over the chat
	// (Discord model — the roster lands in the sidebar, the Calls panel peeks).
	// channelCallPanelOpen drove the old translucent CallModal spawn; the
	// explicit panel toggle (openChannelCallPanel from the sidebar/panel
	// buttons) still sets it.
	// A room that is joined in the middle of a call was not there before it, and what was folded since then stays folded.
	roomPanelWasOpen = call ? get(channelCallPanelOpen) : roomPanelWasOpen && !callPanelDismissedByUser;
	callPanelDismissedByUser = false;
	if (call) channelCallPanelSessionId.set(null); // the window shows this call, not a room that was looked at before
	if (call?.pictures && call.answered) channelCallPanelOpen.set(true);
	summonCallsStubOnJoin(!call?.pictures);
}

/**
 * A private or group call is over and a voice room goes on. Its window stays for somebody who looks at it. Otherwise it comes
 * back if it was there before that call came on top of it, and nobody has folded the window since.
 */
function giveWindowBack(): void {
	const rooms = callSessionManager.list().filter(({ kind }) => kind === 'channel'), shown = get(channelCallPanelSessionId);
	if (get(channelCallPanelOpen) && rooms.some(({ id }) => id === shown)) return;
	channelCallPanelOpen.set(roomPanelWasOpen && !callPanelDismissedByUser && rooms.length > 0);
}

/**
 * Summon the Calls right-panel stub when a call joins (2026-08-27 request):
 * the stub is ADDED to the edge strip if missing (persistent, discoverable)
 * and the panel PEEKS when nothing is pinned — visible confirmation without
 * stealing chat width. A pinned panel is left alone (user intent wins).
 * No peek for a call that shows itself, not even before somebody has answered: it would cover the
 * pictures and Leave, and under the pointer that pressed "Video call" it would stay.
 */
function summonCallsStubOnJoin(peek: boolean): void {
	try {
		addStub('calls');
		// On a phone a panel is a sheet over everything, and the voice strip already says it.
		if (peek && get(rightPanelMode) === 'none' && !get(isMobile)) {
			peekPanel('calls');
		}
	} catch {
		/* layout stores unavailable (SSR / early boot) — never block a join */
	}
}

/**
 * True when a group call has a live mesh peer. Community voice channels have
 * no P2P path (the mesh builder was removed with the manual P2P switch): server
 * mute/deafen/listen-only only hold on the relay or SFU.
 */
function hasConnectedChannelPeer(channelId: string): boolean {
	return [...peerConnections.values()].some(state => state.type === 'call' && state.channelId === channelId && state.pc.connectionState === 'connected');
}

/**
 * Manual route switch for voice-channel calls. Only the relay is a valid
 * target: community voice never moves to direct P2P (see effectiveChain).
 * The relay branch remains so a session left on another route can return.
 * DM/group switching is not supported by the current peer-key contract.
 */
let transportSwitchInFlight = false;
export async function switchCallTransport(socket: Socket, target: 'wabidb' | 'p2p'): Promise<void> {
	if (transportSwitchInFlight) { pushVoiceChannelNotice('A transport switch is already in progress'); return; }
	transportSwitchInFlight = true;
	try { await performCallTransportSwitch(socket, target); }
	finally { transportSwitchInFlight = false; }
}

async function performCallTransportSwitch(socket: Socket, target: 'wabidb' | 'p2p'): Promise<void> {
	if (!get(isInCall)) {
		pushVoiceChannelNotice('Not in a call — nothing to swap');
		return;
	}
	const current = get(callTransportState).activeTransport;
	if (current === target) {
		pushVoiceChannelNotice(`Already on ${target.toUpperCase()}`);
		return;
	}

	const channelSessions = callSessionManager.list().filter((session) => session.kind === 'channel');
	if (!channelSessions.length) {
		pushVoiceChannelNotice('Manual transport switching is available for voice-channel calls');
		return;
	}
	if (target === 'p2p') {
		// Every session here is community voice (kind === 'channel'). Moving it
		// onto browser-to-browser RTP would bypass server mute, deafen and
		// listen-only, so the switch is refused; the server also refuses
		// call-* signalling scoped to a voice channel.
		pushVoiceChannelNotice(COMMUNITY_VOICE_P2P_REFUSAL);
		throw new Error(COMMUNITY_VOICE_P2P_REFUSAL);
	}
	let cancelled = false;
	const unsubscribe = callSessions.subscribe(sessions => {
		if (channelSessions.some(session => !sessions.has(session.id))) cancelled = true;
	});
	const stillWanted = () => !cancelled && get(isInCall);
	try {
		{
			// Back to the relay-first chain (community voice never uses P2P).
			const previousMode = getStoredCallTransportMode();
			const previousState = get(callTransportState);
			setCallTransportMode('auto');
			let joined = 0;

			for (const session of channelSessions) {
				const channelId = session.channelId ?? session.id;
				try {
					if (!stillWanted()) return;
					await connectWabidbCall(socket, channelId, `${brandName} User`, undefined, undefined, session.direction === 'listen');
					if (!stillWanted()) return;
					callSessionManager.markConnected(channelId, 'wabidb');
					joined++;
				} catch (err) {
					console.warn(`[Calling] wabidb swap reconnect failed for ${channelId}:`, err);
				}
			}
			if (joined === 0) {
				setCallTransportMode(previousMode);
				if (stillWanted()) callTransportState.set(previousState);
				pushVoiceChannelNotice('Relay switch failed — the current route was kept');
				throw new Error('No channel relay could be established');
			}
			syncWabidbCapture((cid) => shouldSendAudioToChannel(cid));
			callTransportState.update((state) => ({
				...state,
				activeTransport: 'wabidb' as const,
				isFallback: false,
				reason: 'user_switch',
				checkedAt: Date.now()
			}));
			pushVoiceChannelNotice(joined === channelSessions.length
				? 'Relay joined — playback switches as audio arrives'
				: `Relay joined for ${joined}/${channelSessions.length} channels`);
		}
		syncSpatialAudioGraph();
	} finally { unsubscribe(); }
}

export function closeChannelCallPanel(): void {
	channelCallPanelOpen.set(false);
}

export function toggleChannelCallPanel(): void {
	channelCallPanelOpen.update((open) => !open);
}

/**
 * Toggle the embedded call panel for a SPECIFIC session (2026-09-07 stage
 * targeting). The clicked session's stage renders in the panel WITHOUT
 * becoming the transmit focus — that stays on the focused session (the
 * "Speak here" model). Clicking the already-shown session folds the panel
 * away; clicking a different one retargets in place; a dead id falls back
 * to the focused session at render time (CallModal).
 */
export function toggleChannelCallPanelFor(sessionId?: string): void {
	const open = get(channelCallPanelOpen);
	if (open) {
		const target = get(channelCallPanelSessionId);
		const showing = target && callSessionManager.get(target) ? target : get(focusedCallSessionId);
		// Clicked the call the panel already shows → fold it away.
		if (!sessionId || sessionId === showing) {
			channelCallPanelOpen.set(false);
			return;
		}
	}
	channelCallPanelSessionId.set(sessionId ?? null);
	channelCallPanelOpen.set(true);
}

export function setVoiceTransmitRoutingMode(mode: 'primary' | 'all-listening'): void {
	voiceTransmitMode.set(mode);
	void syncLocalAudioState();
}

export function refreshLocalAudioMuteState(): void {
	void syncLocalAudioState();
}

export async function addVoiceChannelListen(socket: Socket, channelId: string): Promise<void> {
	if (!channelId) return;
	await admittedToRoom(socket, channelId, true);
	listeningVoiceChannels.update((channels) => (
		channels.includes(channelId) ? channels : [...channels, channelId]
	));
}

export function removeVoiceChannelListen(socket: Socket, channelId: string): void {
	if (!channelId) return;
	cancelVoiceJoin(socket, channelId);
	endChannelLock(channelId);
	socket.emit('voice-channel-unsubscribe', { channelId });
	listeningVoiceChannels.update((channels) => channels.filter((id) => id !== channelId));
}

export function isSfuMediaTransportActive(): boolean {
	return get(sfuMediaActive);
}

// ============================================================================
// Utility Functions
// ============================================================================

/** `running`: the call goes on, and a notice that stands over it is not about this. */
function handleMediaError(error: DOMException | Error, action: string, running = false) {
	// A part of the app did not arrive. What stands there about the connection says it better.
	if (!running && isFailedModuleLoad(error)) return;
	if (error instanceof NoMediaHereError) {
		callOfflineNotice.set(null); // it says that the connection is to blame
		showToast(error.message, 'error');
		return;
	}
	const message = error?.message || String(error);
	if (error instanceof DOMException && error.name === 'NotAllowedError') {
		if (!running) callOfflineNotice.set(null); // it says that the connection is to blame
		showToast(callRefusedOnPhone(error) ?? `Permission denied: Please allow camera and microphone access to ${action === 'starting' ? 'start' : 'answer'} a call.`, 'error');
	} else if (error instanceof DOMException && error.name === 'NotFoundError') {
		showToast(`No camera or microphone found to ${action === 'starting' ? 'start' : 'answer'} the call.`, 'error');
	} else if (
		error instanceof DOMException &&
		(error.name === 'NotReadableError' || error.name === 'OverconstrainedError')
	) {
		showToast('Camera or microphone is in use or inaccessible. Please close other applications that might be using it.', 'error');
	} else {
		showToast(`Error ${action} call: ${message}`, 'error');
	}
}

// Update username for a call (called when username info becomes available)
export function updateCallUsername(userId: string, username: string) {
	// Update all peer connection states for this user
	const callKey = getConnectionKey(userId, 'call');
	const callState = peerConnections.get(callKey);
	if (callState) {
		callState.username = username;
	}
	for (const type of ['screen-in', 'screen-out'] as const) {
		const screenState = peerConnections.get(getConnectionKey(userId, type));
		if (screenState) screenState.username = username;
	}

	activeCalls.update(calls => {
		return calls.map(call => {
			if (call.userId === userId) {
				return { ...call, username };
			}
			return call;
		});
	});

	screenShares.update(shares => {
		return shares.map(share => {
			if (share.userId === userId) {
				return { ...share, username };
			}
			return share;
		});
	});
	syncSpatialAudioGraph();
}
