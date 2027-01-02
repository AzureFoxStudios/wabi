import { get } from 'svelte/store';
import { callSessionManager } from './callSessionManager';
import { callConnectionDiagnostics, connectionState } from './callingStateStores';
import type { ConnectionLifecycleState, PeerConnectionState } from './callingTypes';
import { lookAtLine, wayOf, type CandidatePair, type LineHandlers } from './directLineWatch';

type CallStateProvider = () => PeerConnectionState[];

let diagnosticsPollInterval: number | null = null, pollEveryMs = 0;
/** A straight line that gets weak costs seconds for each second in which nobody notices. */
const STRAIGHT_EVERY_MS = 1_000, SERVER_EVERY_MS = 2_000;
let diagnosticsPrevBytesSample: { pc: RTCPeerConnection; bytesSent: number; bytesReceived: number; timestamp: number } | null = null;
let getCallStates: CallStateProvider = () => [];
let line: LineHandlers | null = null;
/** A browser that never answers for one connection is asked again after this. */
const GIVES_UP_AFTER_MS = 10_000;
const asking = new WeakMap<RTCPeerConnection, number>(), looking = new WeakMap<RTCPeerConnection, number>();
/** The numbers that are shown go without an answer that has not come before the next look. */
const NUMBERS_WITHIN_MS = STRAIGHT_EVERY_MS * 0.9;
/** The way through the server had numbers when it was last asked. */
let serverTells = true;

export function resetCallConnectionDiagnostics(state: ConnectionLifecycleState = 'idle'): void {
	diagnosticsPrevBytesSample = null;
	callConnectionDiagnostics.set({
		pingMs: null,
		jitterMs: null,
		outboundPacketLossPct: null,
		inboundPacketLossPct: null,
		outboundKbps: null,
		inboundKbps: null,
		connectionState: state,
		updatedAt: null,
		packetsSent: null,
		packetsReceived: null,
		source: null,
		throughHelper: null
	});
}

/** Null when it got less: one of several connections has ended. */
const kbps = (bytes: number, before: number, seconds: number): number | null => bytes < before ? null : (bytes - before) * 8 / seconds / 1000;

function roundMetric(value: number | null, digits = 1): number | null {
	if (value == null || !Number.isFinite(value)) return null;
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}

/** The pair of addresses this connection uses now. */
function selectedPairOf(stats: RTCStatsReport): CandidatePair | null {
	let selected: CandidatePair | null = null;
	let nominated: CandidatePair | null = null;
	for (const report of stats.values()) {
		if (report.type === 'transport') selected = stats.get(report.selectedCandidatePairId) ?? selected;
		if (report.type !== 'candidate-pair' || report.state !== 'succeeded') continue;
		// Firefox marks the pair itself, and can nominate several that it does not use.
		if (report.selected) selected ??= report;
		if (report.nominated) nominated = report;
	}
	return selected ?? nominated;
}

/** Whether a call helper carries this connection: a relay address at either end is enough. */
function goesThroughHelper(stats: RTCStatsReport): boolean | null {
	const pair = selectedPairOf(stats);
	const ends = [pair?.localCandidateId, pair?.remoteCandidateId].map((id) => id && stats.get(id)?.candidateType);
	if (ends.includes('relay')) return true;
	return ends.every(Boolean) ? false : null;
}

/** Relays + a socket RTT echo cover ping/jitter/loss/bitrate. `onlyWay`: this call has no straight connection. */
async function showServerNumbers(onlyWay: boolean): Promise<void> {
	const numbers = await sampleWabidbTransportDiagnostics();
	serverTells = numbers !== null;
	if (numbers) callConnectionDiagnostics.set(numbers);
	else if (onlyWay) resetCallConnectionDiagnostics(get(connectionState));
}

/** One at a time for each connection. Null when one is still busy, or when it fails. */
async function oneAtATime<T>(busySince: WeakMap<RTCPeerConnection, number>, pc: RTCPeerConnection, work: () => Promise<T>): Promise<T | null> {
	const since = Date.now();
	if (since - (busySince.get(pc) ?? -Infinity) < GIVES_UP_AFTER_MS) return null;
	busySince.set(pc, since);
	try {
		return await work();
	} catch (error) {
		console.warn('[WebRTC] Failed to look at a line:', error);
		return null;
	} finally {
		if (busySince.get(pc) === since) busySince.delete(pc);
	}
}

/** What the browser says about one connection. The look at its line begins with that and waits for no other one. */
async function statsOf(state: PeerConnectionState): Promise<RTCStatsReport | null> {
	const { pc } = state, connected = pc.connectionState === 'connected';
	const stats = await oneAtATime(asking, pc, () => pc.getStats()), handlers = line;
	if (stats && handlers && connected) void oneAtATime(looking, pc, () => lookAtLine(state, wayOf(pc, stats, selectedPairOf(stats), Date.now()), handlers));
	return stats;
}

async function sampleCallConnectionDiagnostics(): Promise<void> {
	const callStates = getCallStates();
	// The numbers are those of the way the call goes. A group goes through the server, and its straight connections carry
	// pictures at most; a voice room has none at all (2026-08-27: diagnostics must work on BOTH transports). The look at
	// the lines does not wait for them.
	const overServer = callStates.every((state) => callSessionManager.get(state.viewSessionId)?.transport === 'wabidb');
	if (overServer) showServerNumbers(!callStates.length).catch((error) => console.warn('[Wabidb] Failed to sample connection diagnostics:', error));
	if (!callStates.length) return;
	try {
		const connected = callStates.filter((state) => state.pc.connectionState === 'connected');
		const asked = connected.length ? connected : callStates.slice(0, 1);
		const tooLate = new Promise<null>((resolve) => { setTimeout(resolve, NUMBERS_WITHIN_MS, null); });
		const reports = await Promise.all(asked.map((state) => Promise.race([statsOf(state), tooLate])));
		// The numbers are those of one connection. Which way it goes is asked of each: in a group one
		// person can be behind a call helper and the others not.
		const first = reports.findIndex(Boolean), stats = reports[first];
		if (!stats || diagnosticsPollInterval === null) return;
		const helped = reports.map((report) => report && goesThroughHelper(report));

		let pingMs: number | null = null;
		let jitterMs: number | null = null;
		let outboundPacketLossPct: number | null = null;
		let inboundPacketLossPct: number | null = null;

		let bytesSent = 0;
		let bytesReceived = 0;
		let packetsSent = 0;
		let packetsLostOutbound = 0;
		let packetsReceived = 0;
		let packetsLostInbound = 0;

		const selectedPair = selectedPairOf(stats);
		if (typeof selectedPair?.currentRoundTripTime === 'number') pingMs = selectedPair.currentRoundTripTime * 1000;

		stats.forEach((report) => {
			if (report.type === 'outbound-rtp') {
				const outbound = report as RTCOutboundRtpStreamStats & { isRemote?: boolean };
				if (outbound.isRemote) return;
				bytesSent += outbound.bytesSent || 0;
				if (typeof outbound.packetsSent === 'number') {
					packetsSent += outbound.packetsSent;
				}
			}

			// Only the other side knows what did not arrive there.
			if (report.type === 'remote-inbound-rtp') packetsLostOutbound += (report as { packetsLost?: number }).packetsLost || 0;

			if (report.type === 'inbound-rtp') {
				const inbound = report as RTCInboundRtpStreamStats & { isRemote?: boolean };
				if (inbound.isRemote) return;
				bytesReceived += inbound.bytesReceived || 0;
				if (typeof inbound.packetsReceived === 'number') {
					packetsReceived += inbound.packetsReceived;
				}
				if (typeof inbound.packetsLost === 'number') {
					packetsLostInbound += inbound.packetsLost;
				}
				if (typeof inbound.jitter === 'number' && inbound.kind === 'audio') {
					jitterMs = inbound.jitter * 1000;
				}
			}
		});

		if (packetsSent > 0) outboundPacketLossPct = Math.max(0, packetsLostOutbound / packetsSent) * 100;

		const inboundPacketTotal = packetsReceived + packetsLostInbound;
		if (inboundPacketTotal > 0) {
			inboundPacketLossPct = (packetsLostInbound / inboundPacketTotal) * 100;
		}

		const now = Date.now();
		let outboundKbps: number | null = null;
		let inboundKbps: number | null = null;
		const { pc } = asked[first];
		if (diagnosticsPrevBytesSample?.pc === pc) {
			const elapsedSec = (now - diagnosticsPrevBytesSample.timestamp) / 1000;
			if (elapsedSec > 0) {
				outboundKbps = kbps(bytesSent, diagnosticsPrevBytesSample.bytesSent, elapsedSec);
				inboundKbps = kbps(bytesReceived, diagnosticsPrevBytesSample.bytesReceived, elapsedSec);
			}
		}
		diagnosticsPrevBytesSample = { pc, bytesSent, bytesReceived, timestamp: now };

		if (!overServer || !serverTells) callConnectionDiagnostics.set({
			pingMs: roundMetric(pingMs, 0),
			jitterMs: roundMetric(jitterMs, 1),
			outboundPacketLossPct: roundMetric(outboundPacketLossPct, 2),
			inboundPacketLossPct: roundMetric(inboundPacketLossPct, 2),
			outboundKbps: roundMetric(outboundKbps, 1),
			inboundKbps: roundMetric(inboundKbps, 1),
			connectionState: get(connectionState),
			updatedAt: now,
			packetsSent,
			packetsReceived,
			source: 'webrtc',
			throughHelper: helped.includes(true) || (helped.includes(null) ? null : false)
		});
	} catch (error) {
		console.warn('[WebRTC] Failed to sample connection diagnostics:', error);
	}
}

// ---------------------------------------------------------------------------
// wabidb transport sampling
//
// The relay reports per-session envelope counters (sent/recv bytes, seq-gap
// loss, inter-arrival jitter). RTT comes from a `wabidb-ping`/`wabidb-pong`
// socket echo (server wiring.rs). Dynamic imports keep this module free of
// static cycles with callingWabidb/socketConnection.
// ---------------------------------------------------------------------------

/** The app makes a new connection to the server each time the line was gone. */
let pingedSocket: unknown = null;
let wabidbPingInFlightAt = 0;
let lastWabidbRttMs: number | null = null;
let wabidbPrevSample: { bytesSent: number; bytesReceived: number; timestamp: number } | null = null;

async function sampleWabidbTransportDiagnostics(): Promise<{
	pingMs: number | null;
	jitterMs: number | null;
	outboundPacketLossPct: number | null;
	inboundPacketLossPct: number | null;
	outboundKbps: number | null;
	inboundKbps: number | null;
	connectionState: ConnectionLifecycleState;
	updatedAt: number;
	packetsSent: number | null;
	packetsReceived: number | null;
	playbackBufferMs: number | null;
	playbackCutMs: number | null;
	playbackGaps: number | null;
	source: 'wabidb';
} | null> {
	const [{ getWabidbRelayDiagnostics }, { getSocket }] = await Promise.all([
		import('./callingWabidb'),
		import('./socketConnection')
	]);

	const relays = getWabidbRelayDiagnostics();
	if (!relays.length) return null;

	let bytesSent = 0;
	let bytesReceived = 0;
	let lostPackets = 0;
	let sentEnvelopes = 0;
	let recvEnvelopes = 0;
	let jitterMs: number | null = null;
	let playbackBufferMs: number | null = null;
	let playbackCutMs: number | null = null;
	let playbackGaps: number | null = null;
	for (const relay of relays) {
		if (typeof relay.playbackBufferMs === 'number') playbackBufferMs = Math.max(playbackBufferMs ?? 0, relay.playbackBufferMs);
		if (typeof relay.playbackCutMs === 'number') playbackCutMs = (playbackCutMs ?? 0) + relay.playbackCutMs;
		if (typeof relay.playbackGaps === 'number') playbackGaps = (playbackGaps ?? 0) + relay.playbackGaps;
		bytesSent += relay.sentBytes ?? 0;
		bytesReceived += relay.recvBytes ?? 0;
		lostPackets += relay.lostPackets ?? 0;
		sentEnvelopes += relay.sentEnvelopes ?? 0;
		recvEnvelopes += relay.recvEnvelopes ?? 0;
		if (typeof relay.jitterMs === 'number' && relay.jitterMs > 0) {
			jitterMs = jitterMs == null ? relay.jitterMs : Math.max(jitterMs, relay.jitterMs);
		}
	}

	// RTT echo — one probe every 2s at most, EMA'd.
	const socket = getSocket();
	if (socket && socket.connected) {
		if (pingedSocket !== socket) {
			pingedSocket = socket;
			wabidbPingInFlightAt = 0;
			lastWabidbRttMs = null; // that was the line before
			socket.on('wabidb-pong', (payload: unknown) => {
				const sentAt = typeof (payload as { t?: number })?.t === 'number' ? (payload as { t: number }).t : 0;
				if (!sentAt) return;
				const rtt = Date.now() - sentAt;
				lastWabidbRttMs = lastWabidbRttMs == null ? rtt : lastWabidbRttMs * 0.7 + rtt * 0.3;
			});
		}
		if (Date.now() - wabidbPingInFlightAt > SERVER_EVERY_MS - STRAIGHT_EVERY_MS / 2) {
			wabidbPingInFlightAt = Date.now();
			socket.emit('wabidb-ping', { t: wabidbPingInFlightAt });
		}
	}

	const now = Date.now();
	let outboundKbps: number | null = null;
	let inboundKbps: number | null = null;
	if (wabidbPrevSample) {
		const elapsedSec = (now - wabidbPrevSample.timestamp) / 1000;
		if (elapsedSec > 0) {
			outboundKbps = kbps(bytesSent, wabidbPrevSample.bytesSent, elapsedSec);
			inboundKbps = kbps(bytesReceived, wabidbPrevSample.bytesReceived, elapsedSec);
		}
	}
	wabidbPrevSample = { bytesSent, bytesReceived, timestamp: now };

	// Outbound loss is unobservable from this side (the relay drops nothing it
	// accepts); report inbound gap loss on the receive leg only.
	let inboundPacketLossPct: number | null = null;
	const inboundTotal = recvEnvelopes + lostPackets;
	if (inboundTotal > 0) {
		inboundPacketLossPct = (lostPackets / inboundTotal) * 100;
	}
	const packetsSent = sentEnvelopes;
	const packetsReceived = recvEnvelopes;

	return {
		pingMs: lastWabidbRttMs == null ? null : roundMetric(lastWabidbRttMs, 0),
		jitterMs: roundMetric(jitterMs, 1),
		outboundPacketLossPct: null,
		inboundPacketLossPct: roundMetric(inboundPacketLossPct, 2),
		outboundKbps: roundMetric(outboundKbps, 1),
		inboundKbps: roundMetric(inboundKbps, 1),
		connectionState: get(connectionState),
		updatedAt: now,
		packetsSent,
		packetsReceived,
		playbackBufferMs: roundMetric(playbackBufferMs, 0),
		playbackCutMs: roundMetric(playbackCutMs, 0),
		playbackGaps,
		source: 'wabidb'
	};
}

export function startCallDiagnosticsPolling(provider: CallStateProvider, handlers: LineHandlers | null = null): void {
	getCallStates = provider;
	line = handlers;
	poll(STRAIGHT_EVERY_MS);
}

function poll(everyMs: number): void {
	if (typeof window === 'undefined' || (diagnosticsPollInterval !== null && pollEveryMs === everyMs)) return;
	if (diagnosticsPollInterval !== null) clearInterval(diagnosticsPollInterval);
	pollEveryMs = everyMs;
	diagnosticsPollInterval = window.setInterval(() => { void sampleCallConnectionDiagnostics(); }, everyMs);
	void sampleCallConnectionDiagnostics();
}

let relayCallLive = false;

/**
 * A voice room runs on the server relay and never makes a peer connection, which was the only
 * thing that started the sampler: its connection details stayed at "Not measured yet". The relay
 * says when it is live; while it is, the sampler runs and a peer connection ending does not stop it.
 */
export function noteRelayCallLive(live: boolean): void {
	relayCallLive = live;
	if (typeof window === 'undefined') return;
	if (live) poll(getCallStates().length ? STRAIGHT_EVERY_MS : SERVER_EVERY_MS);
	else if (getCallStates().length === 0) {
		stopCallDiagnosticsPolling('idle');
	}
}

export function stopCallDiagnosticsPolling(state: ConnectionLifecycleState = 'idle'): void {
	// The last peer connection closing must not blind a relay call that is still running.
	if (relayCallLive) return poll(SERVER_EVERY_MS);
	if (diagnosticsPollInterval !== null) {
		clearInterval(diagnosticsPollInterval);
		diagnosticsPollInterval = null;
	}
	resetCallConnectionDiagnostics(state);
	lastWabidbRttMs = null;
	wabidbPrevSample = null;
}

