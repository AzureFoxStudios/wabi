/**
 * callingScreenShare.ts
 * Screen Share domain extracted from calling_impl_core.ts
 *
 * Manages starting, stopping, and signaling for WebRTC screen shares.
 */

import { derived, get, writable } from 'svelte/store';
import type { Socket } from 'socket.io-client';
import type { PeerConnectionState, CallMediaScope } from './callingTypes';
import {
	activeGroupCall,
	channelCallPanelSessionId,
	isInCall,
	isSharing,
	localScreenStream,
	localScreenShareSessionId,
	outgoingCall,
	sfuMediaActive
} from './callingStateStores';
import { callSessions } from './callSessionManager';
import { lockFor, takesFrom } from './callLocks';
import { getLivekitRoom, getLivekitChannelId } from './callingLivekit';
import { _ } from './i18n';
import { getVoiceAdmission } from './voiceAdmissionState';
import { voiceRestrictionText } from './voiceRestrictionText';
import { getScreenShareQualityProfile } from './mediaRuntime';
import { prefetchTurnCredentials } from './turnConfig';
// Keep transport selection before the display picker, within user activation.
import { wabidbVideoTransportLive, wabidbStartVideo, wabidbStopVideoSource } from './callingWabidb';
import { hasPeerConnection, hasWebCodecs, isWebKitGtk } from './mediaCapabilities';
import { groupMembership } from './groupAccess';
import { getServerUrl } from './serverUrl';
import { connected } from './socketConnection';
import { showToast } from './toast';
import { requestScreenShareAdmission, ScreenShareRefused } from './screenShareAdmission';
import { registerCallSocketOwner } from './callSocketLifecycle';
import {
	getConnectionKey,
	queueIceCandidate as queuePendingIceCandidate,
	flushIceCandidateQueue as flushQueuedIceCandidates
} from './callingWebrtcHelpers';

/** The sound of a shared screen, without this page's own: otherwise the others hear themselves back when somebody
 *  shares the sound of the whole computer. A browser that does not know the wish passes over it. */
const SCREEN_SOUND: MediaTrackConstraints & { restrictOwnAudio: boolean } = { restrictOwnAudio: true };

// ============================================================================
// Dependency Injection
// ============================================================================

export type ScreenShareDeps = {
	captureScope: () => CallMediaScope | null;
	receiveScope: (channelId: string | undefined, peerId: string) => CallMediaScope | null;
	/** False when a direct call's agreed route plan forbids any direct connection. */
	directAllowed: (peerId: string) => boolean;
	peerConnections: Map<string, PeerConnectionState>;
	cleanupPeerConnection: (key: string) => void;
	createPeerConnection: (
		targetId: string,
		username: string,
		type: PeerConnectionState['type'],
		socket: Socket,
		metadata?: Pick<PeerConnectionState, 'channelId' | 'mediaRequestId'>
	) => RTCPeerConnection;
	addTrackWithOptimizations: (
		pc: RTCPeerConnection,
		track: MediaStreamTrack,
		stream: MediaStream
	) => Promise<void>;
	syncSpatialAudioGraph: () => void;
	/** Says it over this connection, or over the next one to the same server. */
	sayItIsOver: (socket: Socket | null, event: 'stop-screen-share', data: object) => void;
};

let deps: ScreenShareDeps | null = null;

export function initScreenShareDeps(d: ScreenShareDeps): void {
	deps = d;
}

function requireDeps(): ScreenShareDeps {
	if (!deps) {
		throw new Error('[screenshare] ScreenShareDeps not initialized — call initScreenShareDeps() first');
	}
	return deps;
}

// ============================================================================
// Screen Share Functions
// ============================================================================

export function canScreenShare(): boolean {
	return typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getDisplayMedia;
}

type ShareOwner = {
	id: string; socket: Socket; socketId: string | undefined; scope: CallMediaScope;
	stream: MediaStream | null; room: ReturnType<typeof getLivekitRoom>;
	promise: Promise<MediaStream | null>; relay: boolean;
	controller: AbortController; disconnected: () => void;
};
let shareOwner: ShareOwner | null = null;
const targetChannel = (owner: ShareOwner) => owner.scope.channelId ?? owner.scope.peerUserId;
/** The call it is shown in, as in callSessionManager. */
const sessionOf = (owner: ShareOwner) => owner.scope.channelId ?? `direct:${owner.scope.peerUserId}`;

/** The call whose connection broke while this person showed a screen there, or was about to. */
const brokenIn = writable<string | null>(null);
export const forgetBrokenShare = () => brokenIn.set(null);
// It ends with that call, and with a sign-out, which leaves the sessions as they are.
callSessions.subscribe((sessions) => { const id = get(brokenIn); if (id && !sessions.has(id)) forgetBrokenShare(); });
isInCall.subscribe((inCall) => { if (!inCall) forgetBrokenShare(); });
/**
 * What the call window says about it, for as long as that call goes on: 'broken', the others see no screen; 'again', the call is
 * back and it can be shared once more. Not 'again' while another call is on top of it, which would get the screen, or while the
 * window shows another one, which would not.
 */
export const brokenShare = derived([brokenIn, callSessions, connected, channelCallPanelSessionId], ([$broken, $sessions, $connected, $looksAt]): 'broken' | 'again' | null => {
	const session = $broken ? $sessions.get($broken) : undefined;
	if (!session) return null;
	const elsewhere = $looksAt !== null && $looksAt !== session.id && $sessions.has($looksAt);
	return $connected && session.lifecycle === 'connected' && session.focus === 'focused' && !elsewhere ? 'again' : 'broken';
});
/** The connection this share began on is gone, and the share with it. */
const lineBroke = (owner: ShareOwner) => !owner.socket.connected || owner.socket.id !== owner.socketId;
const stopped = (owner: ShareOwner) => ({ ...wireScope(owner.scope), requestId: owner.id, targetUserId: owner.scope.peerUserId });
/** The call goes on without the screen. Nobody but this app tells the other side of a private call, where its last picture would stay. */
function shareBroke(owner: ShareOwner): void {
	const id = sessionOf(owner);
	if (!get(isInCall) || !get(callSessions).has(id)) return;
	brokenIn.set(id);
	if (lineBroke(owner) && owner.scope.peerUserId) requireDeps().sayItIsOver(owner.socket, 'stop-screen-share', stopped(owner));
}
const ownerCurrent = (owner: ShareOwner) => shareOwner === owner && owner.scope.current() && !lineBroke(owner);
/** While its line is down, a group call is not `current`, but the person is still in it. */
const stillInCall = (owner: ShareOwner) => owner.scope.current() || (!!owner.scope.channelId && get(activeGroupCall)?.id === owner.scope.channelId);
// The app itself lets go of a connection that was silent for too long. Then no listener of that connection hears of its end.
registerCallSocketOwner({
	disconnected: (socket) => { if (shareOwner?.socket === socket) stopOwnedShare(shareOwner, false, true); },
	initialized: () => {}
});
function wireScope(scope: CallMediaScope) {
	return { channelId: scope.channelId, membershipRevision: scope.channelId ? groupMembership.revision(scope.channelId) : undefined };
}

/** Whole sentences that say what to do: they stay longer than a short word would. */
const say = (text: string) => showToast(text, 'warning', 12_000);

/** The rule of a voice room that keeps this person from showing anything there; '' without one. */
function ruleAgainst(channelId: string | undefined): string {
	const t = get(_), admission = channelId ? getVoiceAdmission(channelId) : null;
	// Somebody who was deafened may share, so that is never the reason.
	const rule = channelId && admission ? voiceRestrictionText(channelId, { ...admission, serverDeafened: false }, t) : '';
	return rule && `${t('calls.share_refused')} ${rule}`;
}

/** The server says no: for a rule of the room, or because it does not count this person in the call right now. */
const refusedWords = (channelId: string | undefined) => ruleAgainst(channelId) || get(_)('calls.share_lost');

/** What stands in the way before anybody has picked a screen; '' when nothing does. */
function inTheWay(socket: Socket | null, scope: CallMediaScope | null, room: ShareOwner['room']): string {
	const t = get(_);
	if (!canScreenShare()) return t(globalThis.isSecureContext ? 'calls.share_not_here' : 'calls.share_not_on_http');
	// Somebody who only listens to a room has no call to show a screen in either.
	if (!scope?.current()) return t(get(outgoingCall) || get(activeGroupCall) ? 'calls.share_not_yet' : 'calls.share_no_call');
	// The server knows of a call only when somebody has answered it.
	if (!socket?.connected || get(outgoingCall)) return t('calls.share_not_yet');
	const rule = ruleAgainst(scope.channelId);
	if (rule || room || wabidbVideoTransportLive(scope.channelId ?? scope.peerUserId)) return rule;
	// Not through the server, so it has to go straight: some engines cannot, and some direct calls may not.
	if (hasPeerConnection() && (scope.channelId || requireDeps().directAllowed(scope.peerUserId!))) return '';
	return t(hasWebCodecs() ? 'calls.share_not_yet' : 'calls.share_not_this_way');
}

/** Why no screen is shared, for the person who wanted to; '' when nobody needs to be told. */
function whyNotShared(owner: ShareOwner, givenUp: boolean, sending: boolean, error: unknown): string {
	const t = get(_), { name, message, status } = error as Partial<Error & { status: number }>;
	// Closing the picker is an answer. A Mac that lets no browser see its screen gives the same name.
	if (name === 'NotAllowedError' && !message?.includes('denied by system')) return '';
	// Another screen may be shared by now, from a picker that was opened later: words about this one would be wrong.
	if (!stillInCall(owner) || (givenUp && shareOwner)) return '';
	if (lineBroke(owner)) return t('calls.share_broke');
	if (givenUp) return '';
	// LiveKit says 403 before our server is asked.
	if (error instanceof ScreenShareRefused || status === 403) return refusedWords(owner.scope.channelId);
	if (sending || owner.room) return t('calls.share_failed'); // LiveKit picks and sends in one step: it may be either
	if (!isWebKitGtk()) return t('calls.share_no_picture');
	// The Linux app's engine says "Invalid constraint" on a desktop where it cannot share a screen (Mint), and the very same
	// when somebody closes the picker of a desktop where it can. So the words fit both. A browser on that computer can,
	// unless the server has only a plain http address: then it would refuse as well.
	const browserCan = /^https:|^http:\/\/(localhost|127\.|\[::1\])/.test(getServerUrl());
	return browserCan ? `${t('calls.share_linux_app')} ${t('calls.share_linux_browser')}` : t('calls.share_linux_app');
}

export function startScreenShare(socket: Socket | null): Promise<MediaStream | null> {
	if (shareOwner && ownerCurrent(shareOwner)) return shareOwner.promise;
	const scope = requireDeps().captureScope(), livekit = getLivekitRoom();
	const room = livekit && scope && get(sfuMediaActive) && getLivekitChannelId() === scope.channelId ? livekit : null;
	// Before the picker: nobody should choose a screen that then goes nowhere.
	const obstacle = inTheWay(socket, scope, room);
	if (!socket || !scope || obstacle) {
		say(obstacle);
		return Promise.resolve(null);
	}
	if (shareOwner) stopOwnedShare(shareOwner, true);
	const owner: ShareOwner = {
		id: crypto.randomUUID(), socket, socketId: socket.id, scope, stream: null, room,
		controller: new AbortController(), disconnected: () => stopOwnedShare(owner, false, true),
		relay: wabidbVideoTransportLive(scope.channelId ?? scope.peerUserId),
		promise: null as unknown as Promise<MediaStream | null>
	};
	shareOwner = owner;
	socket.on('disconnect', owner.disconnected);
	owner.promise = (async () => {
		let stream: MediaStream | null = null, sending = false;
		const goOn = () => { if (!ownerCurrent(owner)) throw new DOMException('Screen share cancelled', 'AbortError'); };
		try {
			if (owner.room) {
				const publication = await owner.room.localParticipant.setScreenShareEnabled(true);
				const track = publication?.track?.mediaStreamTrack;
				if (!track) throw new Error('Screen share did not produce a video track');
				stream = new MediaStream([track]);
			} else {
				// Keep the picker within the user's activation; TURN is fetched
				// later by peer negotiation, not before getDisplayMedia.
				stream = await navigator.mediaDevices.getDisplayMedia({
					video: getScreenShareQualityProfile().constraints, audio: SCREEN_SOUND
				});
			}
			goOn();
			owner.stream = stream;
			for (const track of stream.getAudioTracks()) {
				if (track.readyState !== 'live' || !track.enabled) { stream.removeTrack(track); track.stop(); }
			}
			const video = stream.getVideoTracks().find(track => track.readyState === 'live');
			if (!video) throw new Error('Screen share did not produce a live video track');
			video.onended = () => stopOwnedShare(owner, true);
			sending = true;
			await requestScreenShareAdmission(socket, { ...wireScope(scope), requestId: owner.id, targetUserId: scope.peerUserId }, owner.controller.signal);
			goOn();
			if (owner.relay && !await wabidbStartVideo('screen', stream, targetChannel(owner), () => ownerCurrent(owner))) {
				throw new Error('Screen share relay could not start');
			}
			goOn();
			localScreenShareSessionId.set(sessionOf(owner));
			localScreenStream.set(stream); isSharing.set(true);
			forgetBrokenShare();
			return stream;
		} catch (error) {
			const givenUp = shareOwner !== owner; // on this side
			stream?.getTracks().forEach(track => track.stop());
			stopOwnedShare(owner, false);
			const why = whyNotShared(owner, givenUp, sending, error);
			if (why) {
				console.error('[screenshare] Could not start:', error);
				if (lineBroke(owner)) shareBroke(owner); else say(why);
			}
			return null;
		}
	})();
	return owner.promise;
}

/** `lineGone`: a lost connection may have ended it. That is worth saying; nobody needs to be told of their own Stop. */
function stopOwnedShare(owner: ShareOwner, notify: boolean, lineGone = false): void {
	if (shareOwner !== owner) return;
	shareOwner = null; // onended/late permission cannot stop a replacement
	owner.socket.off('disconnect', owner.disconnected);
	owner.controller.abort();
	wabidbStopVideoSource('screen', targetChannel(owner));
	if (owner.room) void owner.room.localParticipant.setScreenShareEnabled(false).catch(() => {});
	owner.stream?.getTracks().forEach(track => track.stop());
	const shown = owner.stream && get(localScreenStream) === owner.stream;
	if (shown) {
		localScreenStream.set(null); localScreenShareSessionId.set(null);
	}
	isSharing.set(false);
	const { peerConnections, cleanupPeerConnection, syncSpatialAudioGraph } = requireDeps();
	for (const [key, state] of peerConnections) {
		if (state.type === 'screen-share-outbound' && state.mediaRequestId === owner.id) cleanupPeerConnection(key);
	}
	// Also with another call on top by now: the room still shows this screen.
	if (notify && !lineBroke(owner)) owner.socket.emit('stop-screen-share', stopped(owner));
	// The calls hear that a connection goes before it is gone, and a sign-out goes the same way: a moment later it is clear which it was.
	else if (lineGone && shown) queueMicrotask(() => { if (lineBroke(owner)) shareBroke(owner); });
	syncSpatialAudioGraph();
}

export function stopScreenShare(_socket: Socket | null): void {
	if (shareOwner) stopOwnedShare(shareOwner, true);
}

/** The call this screen was shown in is over: the next call with the same person starts without it. */
export function stopEndedScreenShare(): void {
	if (shareOwner && !shareOwner.scope.current()) stopOwnedShare(shareOwner, false);
}

/** The way the shared screen took to the other person is gone for good, and the call goes on. */
export function screenShareLostItsWay(): void {
	const owner = shareOwner;
	if (!owner) return;
	stopOwnedShare(owner, true);
	shareBroke(owner);
}

export function cancelChannelScreenShare(channelId: string): void {
	if (shareOwner?.scope.channelId === channelId) stopOwnedShare(shareOwner, false, true);
}

export function screenShareTargetsCurrent(requestId?: string): boolean {
	return !!shareOwner && ownerCurrent(shareOwner) && !shareOwner.relay && !shareOwner.room &&
		!!shareOwner.stream && (!requestId || requestId === shareOwner.id);
}

export function rejectScreenShare(requestId: string): void {
	if (shareOwner?.id === requestId) {
		const channelId = shareOwner.scope.channelId;
		stopOwnedShare(shareOwner, false);
		say(refusedWords(channelId));
	}
}

/** What the lock of a call of two signs for here: this screen and no other (callLock.ts). */
const screenWords = (which: 'offer' | 'answer', requestId: string | undefined): string => `webrtc-${which}:${requestId ?? ''}`;

export async function createScreenShareOffer(socket: Socket, targetId: string, requestId?: string) {
	const owner = shareOwner;
	if (!owner || !screenShareTargetsCurrent(requestId)) return;
	const { peerConnections, createPeerConnection, cleanupPeerConnection, addTrackWithOptimizations, directAllowed } = requireDeps();
	if (!owner.scope.channelId && (targetId !== owner.scope.peerUserId || !directAllowed(targetId))) return;
	await prefetchTurnCredentials();
	if (!ownerCurrent(owner)) return;
	const key = getConnectionKey(targetId, 'screen-out');
	const previous = peerConnections.get(key);
	if (previous && previous.channelId !== owner.scope.channelId) return;
	const pc = createPeerConnection(targetId, '', 'screen-share-outbound', socket, { channelId: owner.scope.channelId, mediaRequestId: owner.id });
	const state = peerConnections.get(key)!;
	state.channelId = owner.scope.channelId; state.mediaRequestId = owner.id;
	try {
		for (const track of owner.stream!.getTracks()) {
			if (!ownerCurrent(owner)) throw new DOMException('Screen share cancelled', 'AbortError');
			await addTrackWithOptimizations(pc, track, owner.stream!);
		}
		const made = await pc.createOffer();
		await pc.setLocalDescription(made);
		const offer = owner.scope.channelId ? made : await lockFor(targetId).signed(screenWords('offer', owner.id), made);
		if (!ownerCurrent(owner) || peerConnections.get(key) !== state) throw new DOMException('Screen offer superseded', 'AbortError');
		socket.emit('webrtc-offer', { offer, targetId, ...wireScope(owner.scope), requestId: owner.id });
	} catch (error) {
		if (peerConnections.get(key) === state) cleanupPeerConnection(key);
		if (!(error instanceof DOMException && error.name === 'AbortError')) console.error('[screenshare] Offer failed:', error);
	}
}

export async function handleScreenShareOffer(
	socket: Socket, senderId: string, username: string, offer: RTCSessionDescriptionInit,
	channelId?: string, requestId?: string
) {
	const { peerConnections, createPeerConnection, cleanupPeerConnection, receiveScope, directAllowed } = requireDeps();
	const scope = receiveScope(channelId, senderId);
	if (!scope?.current()) return;
	// Answering would give this device's network addresses to the sharer.
	if (!channelId && !directAllowed(senderId)) return;
	const socketId = socket.id;
	const current = () => scope.current() && socket.connected && socket.id === socketId;
	await prefetchTurnCredentials();
	if (!current()) return;
	if (!channelId && (!await takesFrom(senderId, screenWords('offer', requestId), offer) || !current())) return;
	const key = getConnectionKey(senderId, 'screen-in');
	const previous = peerConnections.get(key);
	if (previous && previous.channelId !== channelId) return;
	const pc = createPeerConnection(senderId, username, 'screen-share-inbound', socket, { channelId, mediaRequestId: requestId });
	const state = peerConnections.get(key)!;
	state.channelId = channelId; state.mediaRequestId = requestId;
	try {
		await pc.setRemoteDescription(offer);
		if (!current() || peerConnections.get(key) !== state) throw new DOMException('Screen answer superseded', 'AbortError');
		state.hasRemoteDescription = true;
		await flushQueuedIceCandidates(peerConnections, key);
		const made = await pc.createAnswer();
		await pc.setLocalDescription(made);
		const answer = channelId ? made : await lockFor(senderId).signed(screenWords('answer', requestId), made);
		if (!current() || peerConnections.get(key) !== state) throw new DOMException('Screen answer superseded', 'AbortError');
		socket.emit('webrtc-answer', { answer, targetId: senderId, ...wireScope(scope), requestId });
	} catch (error) {
		if (peerConnections.get(key) === state) cleanupPeerConnection(key);
		if (!(error instanceof DOMException && error.name === 'AbortError')) console.error('[screenshare] Answer failed:', error);
	}
}

export async function handleScreenShareAnswer(senderId: string, answer: RTCSessionDescriptionInit, channelId?: string, requestId?: string) {
	const { peerConnections, receiveScope } = requireDeps();

	const key = getConnectionKey(senderId, 'screen-out');
	const state = peerConnections.get(key);
	const scope = receiveScope(channelId, senderId);
	if (!state || state.channelId !== channelId || state.mediaRequestId !== requestId || !scope?.current()) return;
	if (!channelId && (!await takesFrom(senderId, screenWords('answer', requestId), answer) || peerConnections.get(key) !== state || !scope.current())) return;

	try {
		await state.pc.setRemoteDescription(answer);
		if (peerConnections.get(key) !== state || !scope.current()) return;
		state.hasRemoteDescription = true;
		await flushQueuedIceCandidates(peerConnections, key);
	} catch (err) {
		console.error(`[WebRTC] Failed to set remote description:`, err);
	}
}

export async function handleScreenShareIceCandidate(senderId: string, candidate: RTCIceCandidateInit, channelId?: string, requestId?: string) {
	const { peerConnections, receiveScope } = requireDeps();

	// The share they answer is mine, or it is theirs that I receive.
	const mine = getConnectionKey(senderId, 'screen-out');
	const key = requestId && peerConnections.get(mine)?.mediaRequestId === requestId ? mine : getConnectionKey(senderId, 'screen-in');
	const scope = receiveScope(channelId, senderId);
	if (!scope?.current()) return;
	queuePendingIceCandidate(peerConnections, key, candidate,
		state => scope.current() && state.channelId === channelId && state.mediaRequestId === requestId);
}
