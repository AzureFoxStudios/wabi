/**
 * One direct, unsaved DM between two devices while the server is unreachable
 * (docs/plans/2026-12-01-direct-dm-when-server-down.md).
 *
 * The people carry two signed codes by hand (directDmCodes.ts). This module turns them into a
 * WebRTC data channel, adds the ML-KEM layer when both apps can (directDmCrypto.ts), and keeps
 * the chat in memory only: nothing is written to storage, nothing goes through the server, and
 * ending the chat forgets it. It never touches the Socket.IO connection.
 *
 * One direct chat at a time; starting another ends the current one.
 */
import { writable, get } from 'svelte/store';
import {
	DIRECT_CODE_LIFETIME_MS,
	DirectCodeError,
	createDirectCode,
	directPayloadHash,
	directTranscriptSalt,
	fromBase64Url,
	readDirectCode,
	toBase64Url,
	type DirectCodeProblem
} from './directDmCodes';
import {
	DirectSealError,
	deriveDirectChannel,
	directKemEncapsulate,
	directKemKeyPair,
	directKemSupported,
	type DirectKemKeyPair,
	type DirectRole,
	type SealedDirectChannel
} from './directDmCrypto';
import { directLinkLocalDevice, pinnedDeviceFingerprint, signDirectLinkPayload, verifyDirectLinkPayload } from '$lib/e2ee';
import { getStunServers } from '$lib/turnConfig';
import { hasPeerConnection } from '$lib/mediaCapabilities';

export type DirectDmPhase =
	| 'idle'
	| 'preparing'
	/** Offerer: showing its code, waiting for the reply to be pasted. */
	| 'offer-ready'
	/** Replier: showing its reply code, waiting for the offerer to paste it. */
	| 'answer-ready'
	| 'connecting'
	| 'securing'
	| 'open'
	| 'ended'
	| 'failed';

export type DirectDmProblem =
	| DirectCodeProblem
	| 'no-identity'
	| 'no-webrtc'
	| 'connect-failed'
	| 'connect-timeout'
	| 'not-secured'
	| 'protocol'
	| 'peer-left';

export interface DirectDmMessage {
	id: string;
	mine: boolean;
	text: string;
	at: number;
}

export interface DirectDmView {
	phase: DirectDmPhase;
	channelId: string | null;
	peerUserId: number | null;
	role: DirectRole | null;
	/** The code this device made, to be sent to the other person. */
	myCode: string | null;
	/** Whether the ML-KEM layer is on; null until both codes are known. */
	pq: boolean | null;
	myFingerprint: string | null;
	peerFingerprint: string | null;
	messages: DirectDmMessage[];
	problem: DirectDmProblem | null;
}

const IDLE: DirectDmView = {
	phase: 'idle', channelId: null, peerUserId: null, role: null, myCode: null, pq: null,
	myFingerprint: null, peerFingerprint: null, messages: [], problem: null
};

export const directDm = writable<DirectDmView>(IDLE);

export const DIRECT_MESSAGE_MAX_CHARS = 4000;
const CHANNEL_LABEL = 'wabi-direct-v1';
const MAX_FRAME_CHARS = 64_000;
const GATHER_TIMEOUT_MS = 6000;
const CONNECT_TIMEOUT_MS = 45_000;
const SECURE_TIMEOUT_MS = 15_000;

export interface DirectDmTarget {
	channelId: string;
	peerUserId: number;
}

interface Session {
	channelId: string;
	me: number;
	myDevice: string;
	peer: number;
	role: DirectRole;
	pc: RTCPeerConnection;
	dc: RTCDataChannel | null;
	localPq: boolean;
	pq: boolean;
	offerJson: string | null;
	answerJson: string | null;
	offerHash: string | null;
	kem: DirectKemKeyPair | null;
	sealed: SealedDirectChannel | null;
	/** The channel's opening was handled. A channel that arrives already open also fires `open`. */
	channelUp: boolean;
	sentHello: boolean;
	peerHello: boolean;
	/** A reply is being checked: a second press on Connect changes nothing. */
	completing: boolean;
	inbox: Promise<void>;
	outbox: Promise<void>;
	timers: ReturnType<typeof setTimeout>[];
}

let current: Session | null = null;
/** Goes up when a chat is started or ended, so that one still being prepared notices it was left behind. */
let attempt = 0;

function patch(session: Session, update: Partial<DirectDmView>): void {
	if (current === session) directDm.update((view) => ({ ...view, ...update }));
}

function clearTimers(session: Session): void {
	for (const timer of session.timers) clearTimeout(timer);
	session.timers = [];
}

function arm(session: Session, ms: number, problem: DirectDmProblem): void {
	session.timers.push(setTimeout(() => fail(session, problem), Math.max(0, ms)));
}

function closeTransport(session: Session): void {
	clearTimers(session);
	try { session.dc?.close(); } catch { /* already closed */ }
	try { session.pc.close(); } catch { /* already closed */ }
}

/** Stop this attempt and say why. Messages already shown stay until the person closes. */
function fail(session: Session, problem: DirectDmProblem): void {
	if (current !== session) return;
	closeTransport(session);
	patch(session, { phase: problem === 'peer-left' ? 'ended' : 'failed', problem, myCode: null });
	current = null;
}

function problemOf(error: unknown): DirectDmProblem {
	if (error instanceof DirectCodeError) return error.problem;
	if (error instanceof DirectSealError) return 'not-secured';
	return 'connect-failed';
}

/** End the direct chat and forget everything in it. Safe to call at any time. */
export function endDirectDm(): void {
	const session = current;
	current = null;
	attempt += 1;
	if (session) closeTransport(session);
	directDm.set(IDLE);
}

async function gathered(pc: RTCPeerConnection): Promise<void> {
	if (pc.iceGatheringState === 'complete') return;
	await new Promise<void>((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			pc.removeEventListener('icegatheringstatechange', check);
			resolve();
		};
		const check = () => { if (pc.iceGatheringState === 'complete') finish(); };
		const timer = setTimeout(finish, GATHER_TIMEOUT_MS);
		pc.addEventListener('icegatheringstatechange', check);
	});
}

/** Everything that must hold before any code is made or read on this device. */
async function begin(target: DirectDmTarget, role: DirectRole): Promise<Session | null> {
	endDirectDm();
	const mine = attempt;
	directDm.set({ ...IDLE, phase: 'preparing', channelId: target.channelId, peerUserId: target.peerUserId, role });
	const refuse = (problem: DirectDmProblem) => {
		if (attempt !== mine) return null;
		directDm.set({ ...IDLE, phase: 'failed', channelId: target.channelId, peerUserId: target.peerUserId, role, problem });
		return null;
	};
	if (!hasPeerConnection()) return refuse('no-webrtc');
	let local: Awaited<ReturnType<typeof directLinkLocalDevice>>;
	try {
		local = await directLinkLocalDevice();
	} catch {
		local = null;
	}
	if (!local) return refuse('no-identity');
	const localPq = await directKemSupported();
	let problem: DirectDmProblem = 'no-webrtc';
	let pc: RTCPeerConnection;
	try {
		// The DTLS certificate is explicitly ECDSA P-256: never RSA.
		const certificate = await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' } as EcKeyGenParams);
		if (attempt !== mine) return null;
		problem = 'connect-failed';
		pc = new RTCPeerConnection({ iceServers: getStunServers(), certificates: [certificate] });
	} catch (error) {
		console.warn('[Direct DM] The connection could not be prepared:', error);
		return refuse(problem);
	}
	const session: Session = {
		channelId: target.channelId, me: local.userId, myDevice: local.deviceId, peer: target.peerUserId, role, pc, dc: null,
		localPq, pq: false, offerJson: null, answerJson: null, offerHash: null, kem: null, sealed: null,
		channelUp: false, sentHello: false, peerHello: false, completing: false, inbox: Promise.resolve(), outbox: Promise.resolve(), timers: []
	};
	current = session;
	patch(session, { myFingerprint: local.fingerprint });
	pc.addEventListener('connectionstatechange', () => {
		if (current !== session) return;
		if (pc.connectionState === 'failed') fail(session, get(directDm).phase === 'open' ? 'peer-left' : 'connect-failed');
	});
	return session;
}

/** First person: make a signed offer code for the other person in this DM. */
export async function startDirectOffer(target: DirectDmTarget): Promise<void> {
	const session = await begin(target, 'offer');
	if (!session) return;
	try {
		attachChannel(session, session.pc.createDataChannel(CHANNEL_LABEL, { ordered: true }));
		await session.pc.setLocalDescription(await session.pc.createOffer());
		await gathered(session.pc);
		if (current !== session) return;
		const made = await createDirectCode({
			kind: 'offer', dm: session.channelId, from: { u: session.me, d: session.myDevice }, to: session.peer,
			sdp: session.pc.localDescription?.sdp ?? '', pq: session.localPq
		}, signDirectLinkPayload);
		if (current !== session) return;
		session.offerJson = made.payloadJson;
		session.offerHash = await directPayloadHash(made.payloadJson);
		patch(session, { phase: 'offer-ready', myCode: made.code });
		arm(session, made.payload.exp - Date.now(), 'expired');
	} catch (error) {
		fail(session, problemOf(error));
	}
}

/**
 * First person, after the reply arrives. A code that is refused leaves the offer waiting, so
 * the right reply can still be pasted; only a connection failure ends the attempt.
 */
export async function completeDirectOffer(code: string): Promise<void> {
	const session = current;
	if (!session || session.completing || session.role !== 'offer' || get(directDm).phase !== 'offer-ready' || !session.offerHash) return;
	session.completing = true;
	try {
		await takeReply(session, session.offerHash, code);
	} finally {
		session.completing = false;
	}
}

async function takeReply(session: Session, offerHash: string, code: string): Promise<void> {
	let read: Awaited<ReturnType<typeof readDirectCode>>;
	try {
		read = await readDirectCode(code, {
			kind: 'answer', dm: session.channelId, me: session.me, peer: session.peer, offerHash
		}, verifyDirectLinkPayload);
	} catch (error) {
		patch(session, { problem: problemOf(error) });
		return;
	}
	if (current !== session) return;
	session.answerJson = read.payloadJson;
	session.pq = read.payload.pq && session.localPq;
	clearTimers(session);
	try {
		patch(session, {
			phase: 'connecting', problem: null, myCode: null, pq: session.pq,
			peerFingerprint: await pinnedDeviceFingerprint(session.peer, read.payload.from.d)
		});
		await session.pc.setRemoteDescription({ type: 'answer', sdp: read.payload.sdp });
		arm(session, CONNECT_TIMEOUT_MS, 'connect-timeout');
	} catch (error) {
		fail(session, problemOf(error));
	}
}

/** Second person: check the pasted offer and make the signed reply code. */
export async function acceptDirectOffer(target: DirectDmTarget, code: string): Promise<void> {
	const session = await begin(target, 'answer');
	if (!session) return;
	try {
		const read = await readDirectCode(code, {
			kind: 'offer', dm: session.channelId, me: session.me, peer: session.peer
		}, verifyDirectLinkPayload);
		if (current !== session) return;
		session.offerJson = read.payloadJson;
		session.offerHash = await directPayloadHash(read.payloadJson);
		session.pq = read.payload.pq && session.localPq;
		session.pc.addEventListener('datachannel', (event) => attachChannel(session, event.channel));
		await session.pc.setRemoteDescription({ type: 'offer', sdp: read.payload.sdp });
		await session.pc.setLocalDescription(await session.pc.createAnswer());
		await gathered(session.pc);
		if (current !== session) return;
		const made = await createDirectCode({
			kind: 'answer', dm: session.channelId, from: { u: session.me, d: session.myDevice }, to: session.peer,
			sdp: session.pc.localDescription?.sdp ?? '', pq: session.localPq, offerHash: session.offerHash
		}, signDirectLinkPayload);
		if (current !== session) return;
		session.answerJson = made.payloadJson;
		patch(session, {
			phase: 'answer-ready', myCode: made.code, pq: session.pq,
			peerFingerprint: await pinnedDeviceFingerprint(session.peer, read.payload.from.d)
		});
		arm(session, DIRECT_CODE_LIFETIME_MS, 'connect-timeout');
	} catch (error) {
		fail(session, problemOf(error));
	}
}

function attachChannel(session: Session, channel: RTCDataChannel): void {
	if (current !== session) { channel.close(); return; }
	if (session.dc || channel.label !== CHANNEL_LABEL) {
		channel.close();
		if (!session.dc) fail(session, 'protocol');
		return;
	}
	session.dc = channel;
	channel.addEventListener('open', () => void channelOpened(session));
	channel.addEventListener('message', (event) => {
		session.inbox = session.inbox.then(() => receive(session, event.data)).catch((error) => {
			fail(session, error instanceof DirectSealError ? 'not-secured' : 'protocol');
		});
	});
	channel.addEventListener('close', () => fail(session, 'peer-left'));
	if (channel.readyState === 'open') void channelOpened(session);
}

async function channelOpened(session: Session): Promise<void> {
	if (current !== session || session.channelUp) return;
	session.channelUp = true;
	clearTimers(session);
	patch(session, { phase: 'securing', myCode: null });
	arm(session, SECURE_TIMEOUT_MS, 'not-secured');
	try {
		if (session.pq) {
			if (session.role === 'offer') {
				session.kem = await directKemKeyPair();
				await sendRaw(session, { t: 'kem-pk', pk: toBase64Url(session.kem.publicKey) });
			}
		} else if (session.role === 'offer') {
			await sayHello(session);
		}
		// The answering side only ever replies. Its channel is open first, and a frame it sends
		// before the other side listens is sometimes lost without an error (seen in Chromium).
	} catch (error) {
		fail(session, problemOf(error));
	}
}

async function sayHello(session: Session): Promise<void> {
	await sendFrame(session, { t: 'hello' });
	session.sentHello = true;
	maybeOpen(session);
}

function maybeOpen(session: Session): void {
	if (current !== session || !session.sentHello || !session.peerHello || get(directDm).phase === 'open') return;
	clearTimers(session);
	patch(session, { phase: 'open', problem: null });
}

/** Frames are handled one at a time, in arrival order (`inbox`). Anything unexpected throws. */
async function receive(session: Session, data: unknown): Promise<void> {
	if (current !== session) return;
	if (typeof data !== 'string' || data.length > MAX_FRAME_CHARS) throw new Error('Frame too large or not text');
	const frame = JSON.parse(data);
	if (!frame || typeof frame !== 'object' || typeof frame.t !== 'string') throw new Error('Not a frame');
	if (!session.pq) return receiveInner(session, frame);

	if (!session.sealed) {
		if (!session.offerJson || !session.answerJson) throw new Error('Codes missing');
		const salt = await directTranscriptSalt(session.offerJson, session.answerJson);
		if (session.role === 'answer' && frame.t === 'kem-pk' && typeof frame.pk === 'string') {
			const publicKey = fromBase64Url(frame.pk);
			const { ciphertext, sharedSecret } = await directKemEncapsulate(publicKey);
			session.sealed = await deriveDirectChannel({ role: 'answer', sharedSecret, transcriptSalt: salt, kemPublicKey: publicKey, kemCiphertext: ciphertext });
			await sendRaw(session, { t: 'kem-ct', ct: toBase64Url(ciphertext) });
		} else if (session.role === 'offer' && frame.t === 'kem-ct' && typeof frame.ct === 'string' && session.kem) {
			const ciphertext = fromBase64Url(frame.ct);
			const sharedSecret = await session.kem.decapsulate(ciphertext);
			session.sealed = await deriveDirectChannel({ role: 'offer', sharedSecret, transcriptSalt: salt, kemPublicKey: session.kem.publicKey, kemCiphertext: ciphertext });
			session.kem = null;
		} else {
			throw new Error('Unexpected frame before the layer was set up');
		}
		// The first sealed frame each way confirms both sides hold the same keys.
		await sayHello(session);
		return;
	}
	if (frame.t !== 'sealed') throw new Error('Unsealed frame after the layer was set up');
	const inner = JSON.parse(await session.sealed.open(frame));
	if (!inner || typeof inner !== 'object' || typeof inner.t !== 'string') throw new Error('Not a frame');
	return receiveInner(session, inner);
}

async function receiveInner(session: Session, frame: { t: string; id?: unknown; text?: unknown }): Promise<void> {
	if (frame.t === 'hello') {
		if (session.peerHello) throw new Error('Second hello');
		session.peerHello = true;
		if (!session.pq && session.role === 'answer') await sayHello(session);
		else maybeOpen(session);
		return;
	}
	if (frame.t === 'msg') {
		if (get(directDm).phase !== 'open') throw new Error('Message before the chat opened');
		const { id, text } = frame;
		if (typeof id !== 'string' || id.length === 0 || id.length > 64 || typeof text !== 'string' ||
			text.trim().length === 0 || text.length > DIRECT_MESSAGE_MAX_CHARS) {
			throw new Error('Malformed message');
		}
		patch(session, { messages: [...get(directDm).messages, { id, mine: false, text, at: Date.now() }] });
		return;
	}
	throw new Error(`Unknown frame ${frame.t}`);
}

/** Before the layer exists (and always, without it). Sends keep their order (`outbox`). */
function sendRaw(session: Session, frame: object): Promise<void> {
	const run = session.outbox.then(() => {
		if (current !== session || session.dc?.readyState !== 'open') throw new Error('Channel not open');
		session.dc.send(JSON.stringify(frame));
	});
	session.outbox = run.catch(() => {});
	return run;
}

/** Sealed when the ML-KEM layer is on; plain over DTLS otherwise. */
function sendFrame(session: Session, frame: object): Promise<void> {
	const run = session.outbox.then(async () => {
		if (current !== session || session.dc?.readyState !== 'open') throw new Error('Channel not open');
		const wire = session.pq
			? { t: 'sealed', ...(await requireSealed(session).seal(JSON.stringify(frame))) }
			: frame;
		session.dc.send(JSON.stringify(wire));
	});
	session.outbox = run.catch(() => {});
	return run;
}

function requireSealed(session: Session): SealedDirectChannel {
	if (!session.sealed) throw new DirectSealError('The layer is not set up');
	return session.sealed;
}

/** Send one message. Returns false when it was not sent (chat not open, empty or too long). */
export async function sendDirectMessage(text: string): Promise<boolean> {
	const session = current;
	if (!session || get(directDm).phase !== 'open') return false;
	if (text.trim().length === 0 || text.length > DIRECT_MESSAGE_MAX_CHARS) return false;
	const id = crypto.randomUUID();
	try {
		await sendFrame(session, { t: 'msg', id, text });
	} catch (error) {
		fail(session, error instanceof DirectSealError ? 'not-secured' : 'peer-left');
		return false;
	}
	patch(session, { messages: [...get(directDm).messages, { id, mine: true, text, at: Date.now() }] });
	return true;
}
