import { get } from 'svelte/store';
import { callConnectionDiagnostics, connectionState } from './callingStateStores';
import {
	VIDEO_QUALITY_TIER_PARAMS,
	type ConnectionLifecycleState,
	type PeerConnectionState,
	type VideoQualityTier
} from './callingTypes';

type CallStateProvider = () => PeerConnectionState[];
type NoticeHandler = (text: string) => void;

let diagnosticsPollInterval: number | null = null;
let diagnosticsPrevBytesSample: { bytesSent: number; bytesReceived: number; timestamp: number } | null = null;
let activeVideoQualityTier: VideoQualityTier = 'high';
let lastVideoQualityNoticeAt = 0;
let getCallStates: CallStateProvider = () => [];
let pushNotice: NoticeHandler = () => {};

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

function roundMetric(value: number | null, digits = 1): number | null {
	if (value == null || !Number.isFinite(value)) return null;
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}

function getVideoQualityTierForNetwork(
	jitterMs: number | null,
	outboundPacketLossPct: number | null,
	inboundPacketLossPct: number | null
): VideoQualityTier {
	const jitter = jitterMs ?? 0;
	const worstLoss = Math.max(outboundPacketLossPct ?? 0, inboundPacketLossPct ?? 0);

	if (jitter >= 80 || worstLoss >= 8) return 'audio-priority';
	if (jitter >= 45 || worstLoss >= 4) return 'low';
	if (jitter >= 25 || worstLoss >= 2) return 'medium';
	return 'high';
}

async function applyAdaptiveVideoQualityTier(nextTier: VideoQualityTier): Promise<void> {
	if (nextTier === activeVideoQualityTier) return;

	const params = VIDEO_QUALITY_TIER_PARAMS[nextTier];
	for (const state of getCallStates()) {
		for (const sender of state.pc.getSenders()) {
			if (sender.track?.kind !== 'video') continue;
			try {
				const current = sender.getParameters();
				if (!current.encodings || current.encodings.length === 0) {
					current.encodings = [{}];
				}
				for (const encoding of current.encodings) {
					encoding.maxBitrate = params.maxBitrate;
					encoding.maxFramerate = params.maxFramerate;
					encoding.scaleResolutionDownBy = params.scaleResolutionDownBy;
				}
				await sender.setParameters(current);
			} catch (error) {
				console.warn('[WebRTC] Failed to apply adaptive video tier:', error);
			}
		}
	}

	activeVideoQualityTier = nextTier;
	const now = Date.now();
	if (now - lastVideoQualityNoticeAt > 12_000) {
		if (nextTier === 'audio-priority') {
			pushNotice('Network unstable: prioritizing audio over video');
		} else if (nextTier === 'low') {
			pushNotice('Network adapting: reducing video quality');
		}
		lastVideoQualityNoticeAt = now;
	}
}

type CandidatePair = RTCStats & { currentRoundTripTime?: number; localCandidateId?: string; remoteCandidateId?: string };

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

async function sampleCallConnectionDiagnostics(): Promise<void> {
	try {
		const callStates = getCallStates();
		if (!callStates.length) {
			// No WebRTC peer connections — we may be riding the wabidb relay
			// transport (2026-08-27: diagnostics must work on BOTH transports).
			// Relays + a socket RTT echo cover ping/jitter/loss/bitrate.
			const sampled = await sampleWabidbTransportDiagnostics();
			if (sampled) {
				callConnectionDiagnostics.set(sampled);
			} else {
				resetCallConnectionDiagnostics(get(connectionState));
			}
			return;
		}

		const connected = callStates.filter((state) => state.pc.connectionState === 'connected');
		const reports = await Promise.all((connected.length ? connected : callStates.slice(0, 1)).map((state) => state.pc.getStats()));
		// The numbers are those of one connection. Which way it goes is asked of each: in a group one
		// person can be behind a call helper and the others not.
		const stats = reports[0];
		const helped = reports.map(goesThroughHelper);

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
				const outbound = report as RTCOutboundRtpStreamStats & { isRemote?: boolean; packetsLost?: number };
				if (outbound.isRemote) return;
				bytesSent += outbound.bytesSent || 0;
				if (typeof outbound.packetsSent === 'number') {
					packetsSent += outbound.packetsSent;
				}
				if (typeof outbound.packetsLost === 'number') {
					packetsLostOutbound += outbound.packetsLost;
				}
			}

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

		const outboundPacketTotal = packetsSent + packetsLostOutbound;
		if (outboundPacketTotal > 0) {
			outboundPacketLossPct = (packetsLostOutbound / outboundPacketTotal) * 100;
		}

		const inboundPacketTotal = packetsReceived + packetsLostInbound;
		if (inboundPacketTotal > 0) {
			inboundPacketLossPct = (packetsLostInbound / inboundPacketTotal) * 100;
		}

		const now = Date.now();
		let outboundKbps: number | null = null;
		let inboundKbps: number | null = null;
		if (diagnosticsPrevBytesSample) {
			const elapsedSec = (now - diagnosticsPrevBytesSample.timestamp) / 1000;
			if (elapsedSec > 0) {
				outboundKbps = ((bytesSent - diagnosticsPrevBytesSample.bytesSent) * 8) / elapsedSec / 1000;
				inboundKbps = ((bytesReceived - diagnosticsPrevBytesSample.bytesReceived) * 8) / elapsedSec / 1000;
			}
		}
		diagnosticsPrevBytesSample = { bytesSent, bytesReceived, timestamp: now };

		callConnectionDiagnostics.set({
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

		const nextTier = getVideoQualityTierForNetwork(jitterMs, outboundPacketLossPct, inboundPacketLossPct);
		await applyAdaptiveVideoQualityTier(nextTier);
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

	// RTT echo — one probe per sampler tick (2s), EMA'd.
	const socket = getSocket();
	if (socket && socket.connected) {
		if (pingedSocket !== socket) {
			pingedSocket = socket;
			lastWabidbRttMs = null; // that was the line before
			socket.on('wabidb-pong', (payload: unknown) => {
				const sentAt = typeof (payload as { t?: number })?.t === 'number' ? (payload as { t: number }).t : 0;
				if (!sentAt) return;
				const rtt = Date.now() - sentAt;
				lastWabidbRttMs = lastWabidbRttMs == null ? rtt : lastWabidbRttMs * 0.7 + rtt * 0.3;
			});
		}
		wabidbPingInFlightAt = Date.now();
		socket.emit('wabidb-ping', { t: wabidbPingInFlightAt });
	}

	const now = Date.now();
	let outboundKbps: number | null = null;
	let inboundKbps: number | null = null;
	if (wabidbPrevSample) {
		const elapsedSec = (now - wabidbPrevSample.timestamp) / 1000;
		if (elapsedSec > 0) {
			outboundKbps = ((bytesSent - wabidbPrevSample.bytesSent) * 8) / elapsedSec / 1000;
			inboundKbps = ((bytesReceived - wabidbPrevSample.bytesReceived) * 8) / elapsedSec / 1000;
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

export function startCallDiagnosticsPolling(provider: CallStateProvider, noticeHandler: NoticeHandler): void {
	getCallStates = provider;
	pushNotice = noticeHandler;
	if (typeof window === 'undefined') return;
	if (diagnosticsPollInterval !== null) return;
	diagnosticsPollInterval = window.setInterval(() => {
		void sampleCallConnectionDiagnostics();
	}, 2000);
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
	if (live) {
		if (diagnosticsPollInterval !== null) return;
		diagnosticsPollInterval = window.setInterval(() => {
			void sampleCallConnectionDiagnostics();
		}, 2000);
		void sampleCallConnectionDiagnostics();
	} else if (getCallStates().length === 0) {
		stopCallDiagnosticsPolling('idle');
	}
}

export function stopCallDiagnosticsPolling(state: ConnectionLifecycleState = 'idle'): void {
	// The last peer connection closing must not blind a relay call that is still running.
	if (relayCallLive) return;
	if (diagnosticsPollInterval !== null) {
		clearInterval(diagnosticsPollInterval);
		diagnosticsPollInterval = null;
	}
	resetCallConnectionDiagnostics(state);
	activeVideoQualityTier = 'high';
	lastWabidbRttMs = null;
	wabidbPrevSample = null;
}

