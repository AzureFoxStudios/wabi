/**
 * directLineWatch.ts: asks the browser how a direct connection does, and holds back what its line does not carry.
 * What that is, directLine.ts decides.
 *
 * In a group the voices come through the server. When they are late there, this person's line is weak, and the straight
 * pictures give way as well. Pictures that the server's way has no room for say nothing: the straight ones are the better ones.
 * And no picture is tried on the line of somebody whose app asks for thin voices there.
 */
import { holdPictures } from './callNegotiation';
import type { PeerConnectionState } from './callingTypes';
import { DirectLine, inPieces, type GivesWay, type Way } from './directLine';
import { getMediaRuntimeConfig } from './mediaRuntime';
import type { PictureKind } from './pictureBrake';

export type CandidatePair = RTCStats & {
	currentRoundTripTime?: number; availableOutgoingBitrate?: number; localCandidateId?: string; remoteCandidateId?: string;
};
type Voice = RTCStats & { kind?: string; fractionLost?: number; roundTripTime?: number; concealedSamples?: number; totalSamplesReceived?: number;
	packetsReceived?: number; targetBitrate?: number; bytesSent?: number };

interface Heard { made: number; all: number; packets: number; came: boolean; well: boolean }
interface Said { bytes: number; at: number; most: number }
const lines = new WeakMap<RTCPeerConnection, DirectLine>(), heard = new WeakMap<RTCPeerConnection, Heard>(), said = new WeakMap<RTCPeerConnection, Said>();
/** When the words of the other one began to come in pieces, and when they were told so. */
const piecesSince = new WeakMap<RTCPeerConnection, number>(), askedAt = new WeakMap<RTCPeerConnection, number>();
/** Since when the other one does not do what they were told: their voice comes straight and is not needed, or it is and does not come. */
const unheededSince = new WeakMap<RTCPeerConnection, number>();
/** Who was ever told that they are heard through the server. Nobody else believes it, so the opposite needs no second word. */
const toldHeard = new WeakSet<RTCPeerConnection>();
/** What the other one was asked for takes a while to show. */
const ASK_EVERY_MS = 6_000;
/** With less than this of what it may take, the voice has been made smaller. */
const WHOLE = 0.9;
const voiceOf = (pc: RTCPeerConnection) => pc.getSenders().find((sender) => sender.track?.kind === 'audio');

/** What the browser says about this line. `pair`: the addresses in use. */
export function wayOf(pc: RTCPeerConnection, stats: RTCStatsReport, pair: CandidatePair | null, at: number): Way {
	const all = [...(stats as unknown as Map<string, Voice>).values()].filter((one) => one.kind === 'audio');
	const [voice, theirs, own] = ['remote-inbound-rtp', 'inbound-rtp', 'outbound-rtp'].map((type) => all.find((one) => one.type === type));
	const trip = pair?.currentRoundTripTime ?? voice?.roundTripTime, room = pair?.availableOutgoingBitrate;
	const sent = voiceOf(pc) !== undefined; // one that rests would say for ever what it said last
	return { at, pair: pair?.id ?? '', room: room === undefined ? null : room / 1000, trip: trip === undefined ? null : trip * 1000, lost: sent ? voice?.fractionLost ?? null : null, madeUp: madeUp(pc, theirs),
		...(sent ? ownVoice(pc, own, at) : {}) };
}

/**
 * Since the last look. A connection that has only just begun says nothing: before the first words everything is made up. Neither
 * does one without a packet, nor the first look after that: a microphone that was unplugged over there is no weak line.
 */
function madeUp(pc: RTCPeerConnection, theirs: Voice | undefined): number | null {
	const { totalSamplesReceived: all = 0, concealedSamples: made = 0 } = theirs ?? {}, packets = theirs ? theirs.packetsReceived ?? Infinity : 0, before = heard.get(pc);
	const came = packets === Infinity || packets > (before?.packets ?? 0);
	const part = before?.came && came && all > before.all ? (made - before.made) / (all - before.all) : null, well = before?.well || (part !== null && part < 0.1);
	heard.set(pc, { made, all, packets, came, well });
	return well ? part : null;
}

/** What the browser gives the own voice, and whether that is used. Firefox does not say. */
function ownVoice(pc: RTCPeerConnection, own: Voice | undefined, at: number): Pick<Way, 'voiceSmall' | 'silent'> {
	const target = own?.targetBitrate, bytes = own?.bytesSent ?? 0, before = said.get(pc);
	if (target === undefined) return {};
	// No more than it ever got here, whatever it may take: a browser that never goes higher does not make it smaller.
	const most = Math.max(target, before?.most ?? 0), may = voiceOf(pc)?.getParameters().encodings?.[0]?.maxBitrate ?? Infinity;
	said.set(pc, { bytes, at, most });
	return { voiceSmall: target < Math.min(most, may) * WHOLE, silent: before !== undefined && at > before.at && (bytes - before.bytes) * 8000 / (at - before.at) < target / 2 };
}

/** For how long it has been so, in ms. Null when it is not. */
function lasts(since: WeakMap<RTCPeerConnection, number>, pc: RTCPeerConnection, is: boolean, now: number): number | null {
	if (!is) { since.delete(pc); return null; }
	if (!since.has(pc)) since.set(pc, now);
	return now - since.get(pc)!;
}

export interface LineHandlers {
	/** The connection that takes this person's shared screen to the same person. */
	screenOf: (state: PeerConnectionState) => RTCPeerConnection | undefined;
	/** Whether pictures of that person come here now. */
	getsPictures: (state: PeerConnectionState) => boolean;
	/** In a group: sees who is heard through the server (`state.hearsYou`), and says whether the voices are late there (`weak`), and
	 *  whether that person's line has room for thin ones only. Null where nobody can say. `comesStraight`: that person's voice does. */
	throughServer: (state: PeerConnectionState, comesStraight: boolean) => { weak: boolean; weakThere: boolean } | null;
	/** Changes this connection, in turn with everything else that does. */
	inTurn: (state: PeerConnectionState, work: () => Promise<void>) => Promise<void>;
	/** Other pictures are held back than before (`state.heldBack`), `more` of them, or the other side has to hold back its own. */
	say: (state: PeerConnectionState, more: boolean) => void;
}

/** One look, every second. */
export async function lookAtLine(state: PeerConnectionState, way: Way, { screenOf, getsPictures, throughServer, inTurn, say }: LineHandlers): Promise<void> {
	let line = lines.get(state.pc);
	if (!line) lines.set(state.pc, line = new DirectLine());
	const comes = heard.get(state.pc)?.came === true, server = throughServer(state, comes);
	way = { ...way, tooMuch: state.tooMuchThere === true };
	// Whoever is heard there comes late there, and not here.
	if (server) way.madeUp = server.weak ? 1 : state.hearsYou ? 0 : way.madeUp;
	if (server?.weakThere) Object.assign(way, { voiceSmall: true, silent: false });
	state.tooMuchThere = false;
	const screen = screenOf(state);
	const voice = voiceOf(state.pc);
	const sends: GivesWay[] = [];
	if (state.camera) sends.push('camera');
	if (screen) sends.push('screen');
	if (voice && !getsSmaller(voice)) sends.push('voice-32', 'voice-16');
	line.look(way, sends);

	const pictures = line.held.filter((one): one is PictureKind => one === 'camera' || one === 'screen');
	const before = state.heldBack ?? [], more = pictures.some((one) => !before.includes(one)), changed = more || pictures.length !== before.length;
	state.heldBack = pictures;
	// Which of the two lines is weak nobody can say here. So the pictures stop on both sides; and when there are none and it lasts,
	// a browser that does not do that by itself makes its voice smaller. One that rests needs no asking: only an older app goes on with it.
	const broken = lasts(piecesSince, state.pc, inPieces(way), way.at), rests = state.hearsYou === true && state.remoteHearsYou !== undefined;
	if (broken !== null && (getsPictures(state) || (broken > 0 && !rests)) && way.at - (askedAt.get(state.pc) ?? -Infinity) >= ASK_EVERY_MS) {
		askedAt.set(state.pc, way.at);
		state.tooMuchHere = true;
	}
	// Where a line is full the server can lose that word. Then their voice goes on coming twice, or not at all: it is said again.
	if (state.saidHearsYou) toldHeard.add(state.pc);
	const unheeded = state.remoteHearsYou !== undefined && toldHeard.has(state.pc) && state.saidHearsYou === state.hearsYou && comes === state.hearsYou;
	if ((lasts(unheededSince, state.pc, unheeded, way.at) ?? 0) >= ASK_EVERY_MS) {
		unheededSince.delete(state.pc);
		state.saidHearsYou = undefined;
	}
	// At every look: a camera that was just switched on knows nothing of this, and what a browser refuses now it takes later.
	await Promise.allSettled([hold(state.pc, pictures.includes('camera'), (work) => inTurn(state, work)), screen && hold(screen, pictures.includes('screen'), (work) => work()),
		voice && sends.includes('voice-32') && size(voice, line.held)]);
	if (changed || state.tooMuchHere || (state.keepsConnection && state.hearsYou !== state.saidHearsYou)) say(state, more);
}

/** Nothing on this connection is held back any more. */
export const letPicturesGo = (pc: RTCPeerConnection): Promise<void> => hold(pc, false, (work) => work()).catch(() => undefined);

/** This browser makes a voice smaller by itself when the line is weak (see optimizeSender). */
const getsSmaller = (voice: RTCRtpSender) => (voice.getParameters().encodings?.[0] as { adaptivePtime?: boolean } | undefined)?.adaptivePtime === true;

/** Hold the pictures on this connection back, or let them go: no new ones, and nothing more of the last ones. */
async function hold(pc: RTCPeerConnection, back: boolean, inTurn: (work: () => Promise<void>) => Promise<void>): Promise<void> {
	if (!back) await inTurn(() => holdPictures(pc, false));
	await mayGo(pc, !back);
	if (back) await inTurn(() => holdPictures(pc, true));
}

async function mayGo(pc: RTCPeerConnection, active: boolean): Promise<void> {
	for (const { receiver, sender } of pc.getTransceivers()) {
		if (receiver.track.kind !== 'video') continue;
		const settings = sender.getParameters();
		if (!settings.encodings?.some((one) => (one.active !== false) !== active)) continue;
		for (const one of settings.encodings) one.active = active;
		await sender.setParameters(settings);
	}
}

async function size(voice: RTCRtpSender, held: readonly GivesWay[]): Promise<void> {
	const most = held.includes('voice-16') ? 16_000 : held.includes('voice-32') ? 32_000 : getMediaRuntimeConfig().audioMaxBitrate;
	const settings = voice.getParameters();
	if (!settings.encodings?.some((one) => one.maxBitrate !== most)) return;
	for (const one of settings.encodings) one.maxBitrate = most;
	await voice.setParameters(settings);
}
