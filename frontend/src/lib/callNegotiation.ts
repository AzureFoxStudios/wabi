/**
 * Changing a call that is already connected: a camera goes on or off, or the network changes.
 *
 * Both sides may want a change at any time, also at the same moment. Only the side that made the
 * connection (it placed the call) makes offers; the other one asks it for one. So two offers never
 * cross, and nobody has to take one back: after that Chromium receives the next picture and does
 * not show it. The connection itself is kept and changed in place.
 *
 * Each message also says whether the sender's camera is on, and which pictures a weak line holds back. In a group,
 * where each voice comes through the server as well, it says whether the other one is heard there.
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
	/** The words that come from there arrive in pieces, so please no pictures for a while. */
	tooMuch?: boolean;
	/** Only in a group: that voice comes through the server, so it need not come over this connection as well. */
	hearsYou?: boolean;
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
	/** What the other side sends is too much here, and still has to be said; and the other side said it. */
	tooMuchHere?: boolean;
	tooMuchThere?: boolean;
	/** In a group: whether the other one is heard here through the server, what this side last said about that, and what the other side said. */
	hearsYou?: boolean;
	saidHearsYou?: boolean;
	remoteHearsYou?: boolean;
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
	if (description.tooMuch === true) peer.tooMuchThere = true;
	peer.remoteHearsYou = typeof description.hearsYou === 'boolean' ? description.hearsYou : undefined;
}

/** A camera that is off is not held back. */
const heldBack = (peer: NegotiatedPeer) => (peer.heldBack ?? []).filter((one) => one !== 'camera' || peer.camera);

/** Whether the other side knows already what there is to say. */
export function saidAll(peer: NegotiatedPeer): boolean {
	return !peer.tooMuchHere && peer.saidCamera === Boolean(peer.camera) && (peer.saidHeldBack ?? '') === heldBack(peer).join() && peer.saidHearsYou === peer.hearsYou;
}

/** What goes to the other side. */
export function describe(peer: NegotiatedPeer, description: RTCSessionDescriptionInit): CallDescription {
	const held = heldBack(peer), tooMuch = peer.tooMuchHere === true;
	peer.saidCamera = Boolean(peer.camera);
	peer.saidHeldBack = held.join();
	peer.tooMuchHere = false;
	peer.saidHearsYou = peer.hearsYou;
	return {
		type: description.type, sdp: description.sdp, keepsConnection: true, camera: peer.saidCamera,
		...(held.length ? { heldBack: held } : {}), ...(tooMuch ? { tooMuch } : {}), ...(peer.hearsYou === undefined ? {} : { hearsYou: peer.hearsYou })
	};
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
	await holdPictures(peer.pc, false);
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
	await holdPictures(peer.pc, false);
	const offer = await peer.pc.createOffer({ iceRestart: options.iceRestart === true });
	await peer.pc.setLocalDescription(offer);
	return describe(peer, offer);
}

/** The one place for a camera picture in a call connection; it is used again after switching off. */
function cameraLane(pc: RTCPeerConnection): RTCRtpTransceiver | undefined {
	return pc.getTransceivers().find((lane) => lane.direction !== 'stopped' && lane.receiver.track.kind === 'video');
}

const sends = (direction: string | null | undefined) => direction === 'sendrecv' || direction === 'sendonly';

/** The lanes this side holds back by itself, with the direction the two agreed on. */
const heldLanes = new WeakMap<RTCPeerConnection, Map<RTCRtpTransceiver, RTCRtpTransceiverDirection>>();
const refused = new WeakSet<RTCPeerConnection>();
/** Tried in Chromium and Firefox. The WebKit of Safari gave no answer. */
const playsBothParts = () => typeof navigator !== 'undefined' && !navigator.vendor?.startsWith('Apple');

/**
 * Hold the pictures that go out over this connection back, or let them go, without a word to the other side.
 *
 * Without that the browser goes on with the last ones: it repeats what got lost of them, on a weak line for up to forty
 * seconds, and the voice waits behind all of it. It stops when the connection by its description sends no picture. So
 * this side plays both parts of a negotiation. For the other one it answers with what that one said last, and with the
 * directions that fit. The other side never hears of it. So whenever the two really negotiate, everything has to be as
 * they agreed before: otherwise the next picture is sent, and not shown.
 */
export async function holdPictures(pc: RTCPeerConnection, back: boolean): Promise<void> {
	const agreed = heldLanes.get(pc) ?? new Map<RTCRtpTransceiver, RTCRtpTransceiverDirection>();
	const lanes = back ? pc.getTransceivers().filter((lane) => lane.receiver.track.kind === 'video' && sends(lane.direction) && sends(lane.currentDirection)) : [...agreed.keys()];
	const mine = pc.currentLocalDescription, theirs = pc.currentRemoteDescription;
	if (!lanes.length || !mine || !theirs || pc.signalingState !== 'stable' || refused.has(pc) || !playsBothParts()) return;
	for (const lane of lanes) {
		if (back) agreed.set(lane, lane.direction);
		lane.direction = !back ? agreed.get(lane)! : lane.direction === 'sendrecv' ? 'recvonly' : 'inactive';
	}
	heldLanes.set(pc, agreed);
	try {
		const offer = await pc.createOffer();
		await pc.setLocalDescription(offer);
		await pc.setRemoteDescription({ type: 'answer', sdp: theirPart(theirs.sdp, mine.sdp, offer.sdp ?? '', lanes.map(({ mid }) => mid), back) });
		if (!back) agreed.clear();
	} catch (error) {
		// This browser does not take it. What it has agreed on really holds again.
		refused.add(pc);
		for (const [lane, direction] of agreed) lane.direction = direction;
		agreed.clear();
		if (pc.signalingState !== 'stable') await pc.setLocalDescription({ type: 'rollback' });
		throw error;
	}
}

const sections = (sdp: string) => sdp.split(/(?=^m=)/m);
const midOf = (section: string) => /^a=mid:(\S+)/m.exec(section)?.[1] ?? '';
const formatsOf = (section: string) => /^m=\S+ \S+ \S+ (.*?)\r?$/m.exec(section)?.[1].split(' ') ?? [];

/**
 * What the other side would answer to `offer`, which sends no picture in these lanes, or sends them again: what it said
 * last, with the directions that fit. An answer may only name what the offer has, and it may have been an offer. The
 * addresses are known already; to name them again would begin the search for a way anew.
 */
function theirPart(theirs: string, mine: string, offer: string, lanes: (string | null)[], back: boolean): string {
	const role = /^a=setup:active/m.test(mine) ? 'passive' : 'active', offered = new Map(sections(offer).map((one) => [midOf(one), one]));
	return sections(theirs).map((section) => {
		const mid = midOf(section), has = offered.get(mid) ?? section, formats = formatsOf(has);
		section = section.replace(/^a=setup:actpass/m, `a=setup:${role}`).replace(/^a=(candidate:.*|end-of-candidates)\r?\n/gm, '')
			.replace(/^a=extmap:\S+ (\S+).*\r?\n/gm, (line, name: string) => has.includes(` ${name}`) ? line : '')
			.replace(/^a=(?:rtpmap|fmtp|rtcp-fb):(\d+) .*\r?\n/gm, (line, format: string) => formats.includes(format) ? line : '')
			.replace(/^(m=\S+ \S+ \S+) (.*?)(\r?)$/m, (_, start: string, all: string, end: string) => `${start} ${all.split(' ').filter((one) => formats.includes(one)).join(' ')}${end}`);
		if (!lanes.includes(mid)) return section;
		return section.replace(/^a=(sendrecv|sendonly|recvonly|inactive)/m, (_, was: string) => was.startsWith('send') ? `a=${back ? 'sendonly' : 'sendrecv'}` : `a=${back ? 'inactive' : 'recvonly'}`);
	}).join('');
}

/** Whether the other side gets this side's camera over this connection, or did before it went off. */
export function carriesCamera(peer: NegotiatedPeer): boolean {
	const lane = cameraLane(peer.pc);
	return Boolean(peer.camera) || sends((lane && heldLanes.get(peer.pc)?.get(lane)) ?? lane?.direction);
}

/** Whether the other side still has to agree to what this side wants to send. */
export function offerNeeded(peer: NegotiatedPeer): boolean {
	return Boolean(peer.camera) && !heldLanes.get(peer.pc)?.size && !sends(cameraLane(peer.pc)?.currentDirection);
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
	await holdPictures(peer.pc, false);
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
