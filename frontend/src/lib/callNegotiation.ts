/**
 * Changing a call that is already connected: a camera goes on or off, or the network changes.
 *
 * Both sides may want a change at any time, also at the same moment. Only the side that made the
 * connection (it placed the call) makes offers; the other one asks it for one. So two offers never
 * cross, and nobody has to take one back: after that Chromium receives the next picture and does
 * not show it. The connection itself is kept and changed in place.
 *
 * Each message also says whether the sender's camera is on, and which pictures a weak line holds back.
 * The lane for the picture stays open once it was used, so most changes need no offer at all, only the word.
 *
 * An older app does it differently. As the side that answered it builds a new connection for every
 * offer; as the side that called it takes no offer at all. So each message says `keepsConnection`,
 * which older apps and the server pass over, and an older app never gets the short messages.
 *
 * No stores and no sockets here: the call engine sends what these functions return.
 */

import type { PictureKind } from './pictureBrake';

/** What travels as the `offer` of `call-offer` and the `answer` of `call-answer-sdp`. */
export interface CallDescription extends RTCSessionDescriptionInit {
	/** This app changes a running connection in place. */
	keepsConnection?: boolean;
	/** Whether the sender's camera is on now. */
	camera?: boolean;
	/** On, but held back for now: the sender's line is too weak for them. */
	heldBack?: PictureKind[];
	/** No offer (its `sdp` is empty): only the word about the camera, and perhaps a wish for an offer. */
	word?: { wantsOffer: boolean; newPath?: boolean };
}

/** The part of a call's peer state that negotiation reads and writes. */
export interface NegotiatedPeer {
	pc: RTCPeerConnection;
	/** This side answered the first offer: it never makes one, it asks. */
	answersOffer?: boolean;
	/** The other app changes its connection in place too. */
	keepsConnection?: boolean;
	/** The camera this connection sends, or will send as soon as there is a lane for it. */
	camera?: MediaStreamTrack | null;
	/** What this side last said about its camera, and what the other side said. */
	saidCamera?: boolean;
	remoteCamera?: boolean;
	/** The pictures this side holds back because of its line, what it last said about them, and what the other side said. */
	heldBack?: PictureKind[];
	saidHeldBack?: string;
	remoteHeldBack?: PictureKind[];
	/** Certificate of the connection at the other end. */
	remoteCertificate?: string;
	/** Another offer has to follow when the one under way is answered. */
	offerWaiting?: boolean;
	/** Fails when this side closes the connection. */
	closed?: Promise<never>;
	close?: () => void;
}

/** Lets `whileOpen` end what still runs on this connection when `close` is called. */
export function watchClosing(peer: NegotiatedPeer): void {
	peer.closed = new Promise((_, reject) => { peer.close = () => reject(new DOMException('The connection was closed', 'AbortError')); });
	peer.closed.catch(() => undefined);
}

/**
 * Work on one connection. A browser never answers what was asked of a connection that is closed
 * meanwhile, so without this the queue of that person would wait for ever, also in the next call.
 */
export function whileOpen<T>(peer: NegotiatedPeer, work: () => Promise<T>): Promise<T> {
	return peer.closed ? Promise.race([work(), peer.closed]) : work();
}

function certificateOf(sdp: string | undefined): string {
	return /^a=fingerprint:\s*(.+?)\s*$/im.exec(sdp ?? '')?.[1].toLowerCase() ?? '';
}

function remember(peer: NegotiatedPeer, description: CallDescription): void {
	peer.remoteCertificate = certificateOf(description.sdp);
	peer.keepsConnection = description.keepsConnection === true;
	hear(peer, description);
}

/** What a message from the other side says about its pictures. */
export function hear(peer: NegotiatedPeer, description: CallDescription): void {
	peer.remoteCamera = typeof description.camera === 'boolean' ? description.camera : undefined;
	const held: unknown = description.heldBack;
	peer.remoteHeldBack = (['camera', 'screen'] as const).filter((one) => Array.isArray(held) && held.includes(one));
}

/** A camera that is off is not held back. */
const heldBack = (peer: NegotiatedPeer) => (peer.heldBack ?? []).filter((one) => one !== 'camera' || peer.camera);

/** Whether the other side knows already what there is to say about this side's pictures. */
export function saidAll(peer: NegotiatedPeer): boolean {
	return peer.saidCamera === Boolean(peer.camera) && (peer.saidHeldBack ?? '') === heldBack(peer).join();
}

/** What goes to the other side. */
export function describe(peer: NegotiatedPeer, description: RTCSessionDescriptionInit): CallDescription {
	const held = heldBack(peer);
	peer.saidCamera = Boolean(peer.camera);
	peer.saidHeldBack = held.join();
	return { type: description.type, sdp: description.sdp, keepsConnection: true, camera: peer.saidCamera, ...(held.length ? { heldBack: held } : {}) };
}

/** Only for an app that keeps its connection: an older one takes every offer for a real one. */
export function word(peer: NegotiatedPeer, wantsOffer: boolean, newPath = false): CallDescription {
	return { ...describe(peer, { type: 'offer', sdp: '' }), word: { wantsOffer, newPath } };
}

/** Whether an offer changes the connection this peer has, rather than starting another one. */
export function changesConnection(peer: NegotiatedPeer, offer: CallDescription): boolean {
	const certificate = certificateOf(offer.sdp);
	return certificate !== '' && certificate === peer.remoteCertificate && peer.pc.signalingState === 'stable';
}

/** Take in an offer: the first of a new connection, or one that changes it. */
export async function acceptOffer(peer: NegotiatedPeer, offer: CallDescription): Promise<void> {
	await peer.pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
	remember(peer, offer);
}

export async function makeAnswer(peer: NegotiatedPeer): Promise<CallDescription> {
	const answer = await peer.pc.createAnswer();
	await peer.pc.setLocalDescription(answer);
	return describe(peer, answer);
}

/** False when no offer of ours waits for an answer, for example when it was sent twice. */
export async function acceptAnswer(peer: NegotiatedPeer, answer: CallDescription): Promise<boolean> {
	if (peer.pc.signalingState !== 'have-local-offer') return false;
	await peer.pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
	remember(peer, answer);
	return true;
}

/**
 * The next offer to send, or null when it has to wait for the answer to the one under way.
 * `again` repeats the offer under way: its answer did not come.
 */
export async function makeOffer(peer: NegotiatedPeer, options: { again?: boolean; iceRestart?: boolean } = {}): Promise<CallDescription | null> {
	if (peer.pc.signalingState !== 'stable' && !options.again) {
		peer.offerWaiting = true;
		return null;
	}
	peer.offerWaiting = false;
	const offer = await peer.pc.createOffer({ iceRestart: options.iceRestart === true });
	await peer.pc.setLocalDescription(offer);
	return describe(peer, offer);
}

/** The one place for a camera picture in a call connection; it is used again after switching off. */
function cameraLane(pc: RTCPeerConnection): RTCRtpTransceiver | undefined {
	return pc.getTransceivers().find((lane) => lane.direction !== 'stopped' && lane.receiver.track.kind === 'video');
}

const sends = (direction: string | null | undefined) => direction === 'sendrecv' || direction === 'sendonly';

/** Whether the other side still has to agree to what this side wants to send. */
export function offerNeeded(peer: NegotiatedPeer): boolean {
	return Boolean(peer.camera) && !sends(cameraLane(peer.pc)?.currentDirection);
}

/** Leave a place in the next offer for a picture from the other side. */
export function expectCamera(pc: RTCPeerConnection): void {
	if (!cameraLane(pc)) pc.addTransceiver('video', { direction: 'recvonly' });
}

/**
 * Put this camera into the connection, or take it out with null. The side that answers waits for
 * the lane an offer brings; it calls this again then.
 */
export async function setPeerCamera(peer: NegotiatedPeer, camera: MediaStreamTrack | null, stream: MediaStream): Promise<void> {
	peer.camera = camera;
	const lane = cameraLane(peer.pc);
	if (!camera) return lane?.sender.replaceTrack(null);
	if (!lane) {
		if (!peer.answersOffer) peer.pc.addTrack(camera, stream);
		return;
	}
	if (typeof lane.sender.setStreams !== 'function') {
		if (lane.sender.track !== camera) peer.pc.addTrack(camera, stream); // takes this lane when it was never used
		return;
	}
	if (lane.sender.track !== camera) await lane.sender.replaceTrack(camera);
	lane.sender.setStreams(stream);
	if (!sends(lane.direction)) lane.direction = 'sendrecv';
}

/** One thing at a time for each peer, in the order it came. */
export class PeerQueue {
	private readonly last = new Map<string, Promise<unknown>>();

	run<T>(key: string, step: () => T | Promise<T>): Promise<T> {
		const done = (this.last.get(key) ?? Promise.resolve()).then(step);
		const settled = done.catch(() => undefined);
		this.last.set(key, settled);
		void settled.then(() => { if (this.last.get(key) === settled) this.last.delete(key); });
		return done;
	}
}
