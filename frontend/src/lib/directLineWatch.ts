/**
 * directLineWatch.ts: asks the browser how a direct connection does, and holds back what its line does not carry.
 * What that is, directLine.ts decides.
 */
import type { PeerConnectionState } from './callingTypes';
import { DirectLine, type GivesWay, type Way } from './directLine';
import { getMediaRuntimeConfig } from './mediaRuntime';
import type { PictureKind } from './pictureBrake';

export type CandidatePair = RTCStats & {
	currentRoundTripTime?: number; availableOutgoingBitrate?: number; localCandidateId?: string; remoteCandidateId?: string;
};
type FromThere = RTCStats & { kind?: string; fractionLost?: number; roundTripTime?: number };

/** What the browser says about this line. `pair`: the addresses in use. */
export function wayOf(stats: RTCStatsReport, pair: CandidatePair | null, at: number): Way {
	const voice = [...(stats as unknown as Map<string, FromThere>).values()].find((one) => one.type === 'remote-inbound-rtp' && one.kind === 'audio');
	const trip = pair?.currentRoundTripTime ?? voice?.roundTripTime, room = pair?.availableOutgoingBitrate;
	return { at, pair: pair?.id ?? '', room: room === undefined ? null : room / 1000, trip: trip === undefined ? null : trip * 1000, lost: voice?.fractionLost ?? null };
}

const lines = new WeakMap<RTCPeerConnection, DirectLine>();

/** One look, every two seconds. `screen`: the connection this person's shared screen takes to the same person.
 *  Says whether other pictures are held back than before; `state.heldBack` names them. */
export async function lookAtLine(state: PeerConnectionState, way: Way, screen?: RTCPeerConnection): Promise<boolean> {
	let line = lines.get(state.pc);
	if (!line) lines.set(state.pc, line = new DirectLine());
	const voice = state.pc.getSenders().find((sender) => sender.track?.kind === 'audio');
	const sends: GivesWay[] = [];
	if (state.camera) sends.push('camera');
	if (screen) sends.push('screen');
	if (voice && !getsSmaller(voice)) sends.push('voice-32', 'voice-16');
	line.look(way, sends);

	const pictures = line.held.filter((one): one is PictureKind => one === 'camera' || one === 'screen');
	const changed = pictures.join() !== (state.heldBack ?? []).join();
	state.heldBack = pictures;
	// At every look: a camera that was just switched on knows nothing of this, and what a browser refuses now it takes later.
	await Promise.allSettled([hold(state.pc, pictures.includes('camera')), screen && hold(screen, pictures.includes('screen')),
		voice && sends.includes('voice-32') && size(voice, line.held)]);
	return changed;
}

/** This browser makes a voice smaller by itself when the line is weak (see optimizeSender). */
const getsSmaller = (voice: RTCRtpSender) => (voice.getParameters().encodings?.[0] as { adaptivePtime?: boolean } | undefined)?.adaptivePtime === true;

/** Hold the pictures on this connection back, or let them go. Their place in it stays, so nobody has to agree to anything. */
async function hold(pc: RTCPeerConnection, back: boolean): Promise<void> {
	for (const { receiver, sender } of pc.getTransceivers()) {
		if (receiver.track.kind !== 'video') continue;
		const settings = sender.getParameters();
		if (!settings.encodings?.some((one) => (one.active === false) !== back)) continue;
		for (const one of settings.encodings) one.active = !back;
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
