/**
 * directLineWatch.ts: asks the browser how a direct connection does, and holds back what its line does not carry.
 * What that is, directLine.ts decides.
 */
import { holdPictures } from './callNegotiation';
import type { PeerConnectionState } from './callingTypes';
import { DirectLine, inPieces, type GivesWay, type Way } from './directLine';
import { getMediaRuntimeConfig } from './mediaRuntime';
import type { PictureKind } from './pictureBrake';

export type CandidatePair = RTCStats & {
	currentRoundTripTime?: number; availableOutgoingBitrate?: number; localCandidateId?: string; remoteCandidateId?: string;
};
type Voice = RTCStats & { kind?: string; fractionLost?: number; roundTripTime?: number; concealedSamples?: number; totalSamplesReceived?: number; targetBitrate?: number };

interface Heard { made: number; all: number; well: boolean }
const lines = new WeakMap<RTCPeerConnection, DirectLine>(), heard = new WeakMap<RTCPeerConnection, Heard>();
/** When the words of the other one began to come in pieces, and when they were told so. */
const piecesSince = new WeakMap<RTCPeerConnection, number>(), askedAt = new WeakMap<RTCPeerConnection, number>();
/** What the other one was asked for takes a while to show. */
const ASK_EVERY_MS = 6_000;
/** With less than this of what it may take, the voice has been made smaller. */
const WHOLE = 0.9;

/** What the browser says about this line. `pair`: the addresses in use. */
export function wayOf(pc: RTCPeerConnection, stats: RTCStatsReport, pair: CandidatePair | null, at: number): Way {
	const all = [...(stats as unknown as Map<string, Voice>).values()].filter((one) => one.kind === 'audio');
	const [voice, theirs, own] = ['remote-inbound-rtp', 'inbound-rtp', 'outbound-rtp'].map((type) => all.find((one) => one.type === type));
	const trip = pair?.currentRoundTripTime ?? voice?.roundTripTime, room = pair?.availableOutgoingBitrate;
	return { at, pair: pair?.id ?? '', room: room === undefined ? null : room / 1000, trip: trip === undefined ? null : trip * 1000, lost: voice?.fractionLost ?? null, madeUp: madeUp(pc, theirs),
		voiceSmall: (own?.targetBitrate ?? Infinity) < getMediaRuntimeConfig().audioMaxBitrate * WHOLE };
}

/** Since the last look. A connection that has only just begun says nothing: before the first words everything is made up. */
function madeUp(pc: RTCPeerConnection, theirs: Voice | undefined): number | null {
	const all = theirs?.totalSamplesReceived, made = theirs?.concealedSamples, before = heard.get(pc);
	if (all === undefined || made === undefined) return null;
	const part = before && all > before.all ? (made - before.made) / (all - before.all) : null, well = before?.well || (part !== null && part < 0.1);
	heard.set(pc, { made, all, well });
	return well ? part : null;
}

export interface LineHandlers {
	/** The connection that takes this person's shared screen to the same person. */
	screenOf: (state: PeerConnectionState) => RTCPeerConnection | undefined;
	/** Whether pictures of that person come here now. */
	getsPictures: (state: PeerConnectionState) => boolean;
	/** Changes this connection, in turn with everything else that does. */
	inTurn: (state: PeerConnectionState, work: () => Promise<void>) => Promise<void>;
	/** Other pictures are held back than before (`state.heldBack`), or the other side has to hold back its own. */
	say: (state: PeerConnectionState) => void;
}

/** One look, every second. */
export async function lookAtLine(state: PeerConnectionState, way: Way, { screenOf, getsPictures, inTurn, say }: LineHandlers): Promise<void> {
	let line = lines.get(state.pc);
	if (!line) lines.set(state.pc, line = new DirectLine());
	way = { ...way, tooMuch: state.tooMuchThere === true };
	state.tooMuchThere = false;
	const screen = screenOf(state);
	const voice = state.pc.getSenders().find((sender) => sender.track?.kind === 'audio');
	const sends: GivesWay[] = [];
	if (state.camera) sends.push('camera');
	if (screen) sends.push('screen');
	if (voice && !getsSmaller(voice)) sends.push('voice-32', 'voice-16');
	line.look(way, sends);

	const pictures = line.held.filter((one): one is PictureKind => one === 'camera' || one === 'screen');
	const changed = pictures.join() !== (state.heldBack ?? []).join();
	state.heldBack = pictures;
	// Which of the two lines is weak nobody can say here. So the pictures stop on both sides; and when there are none and it lasts,
	// a browser that does not do that by itself makes its voice smaller.
	const since = inPieces(way) ? piecesSince.get(state.pc) ?? way.at : null;
	if (since === null) piecesSince.delete(state.pc); else piecesSince.set(state.pc, since);
	if (since !== null && (getsPictures(state) || way.at > since) && way.at - (askedAt.get(state.pc) ?? -Infinity) >= ASK_EVERY_MS) {
		askedAt.set(state.pc, way.at);
		state.tooMuchHere = true;
	}
	// At every look: a camera that was just switched on knows nothing of this, and what a browser refuses now it takes later.
	await Promise.allSettled([hold(state.pc, pictures.includes('camera'), (work) => inTurn(state, work)), screen && hold(screen, pictures.includes('screen'), (work) => work()),
		voice && sends.includes('voice-32') && size(voice, line.held)]);
	if (changed || state.tooMuchHere) say(state);
}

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
