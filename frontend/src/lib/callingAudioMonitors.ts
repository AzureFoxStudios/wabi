import { get } from 'svelte/store';
import { activeCalls, isDeafened, isLocalSpeaking, isMuted, speakingUsers } from './callingStateStores';
import { ensureSpeakingAudioContext } from './audioCapture';
import {
	SPEAKING_DEBOUNCE_MS,
	SPEAKING_HOLD_MS,
	SPEAKING_POLL_INTERVAL_MS,
	SPEAKING_RMS_THRESHOLD,
	SPEAKING_THRESHOLD,
	type SpeakingMonitor
} from './callingTypes';
import { retireStreamSource } from './streamSourceRetire';

const remoteSpeakingMonitors = new Map<string, SpeakingMonitor>();
let localSpeakingMonitor: SpeakingMonitor | null = null;

function computeRms(data: Uint8Array): number {
	let sumSquares = 0;
	for (let i = 0; i < data.length; i += 1) {
		const normalized = (data[i] - 128) / 128;
		sumSquares += normalized * normalized;
	}
	return Math.sqrt(sumSquares / data.length);
}

const heardUntil = new Map<string, number>();
let markTimer: number | null = null;

/**
 * Somebody is heard, as loud as speech. One voice can come over the server and over a direct connection at
 * once, and only one of the two is played. So each side says when it hears somebody and neither that it does
 * not: the mark goes a moment after the last sound. In between words it stays.
 */
function heard(userId: string): void {
	heardUntil.set(userId, Date.now() + SPEAKING_HOLD_MS);
	// Once, not with each of the 25 pieces a second: every list of people is drawn again each time.
	if (!get(speakingUsers).has(userId)) speakingUsers.update((users) => new Set(users).add(userId));
	markTimer ??= window.setInterval(() => {
		const silent = [...heardUntil].filter(([, until]) => Date.now() > until).map(([id]) => id);
		if (silent.length) speakingUsers.update((users) => new Set([...users].filter((id) => !silent.includes(id))));
		for (const id of silent) heardUntil.delete(id);
		if (heardUntil.size) return;
		clearInterval(markTimer!);
		markTimer = null;
	}, 300);
}

export function stopRemoteSpeakingMonitor(userId: string): void {
	const monitor = remoteSpeakingMonitors.get(userId);
	if (!monitor) return;
	clearInterval(monitor.intervalId);
	try {
		retireStreamSource(monitor.source);
		monitor.analyser.disconnect();
	} catch {
		// no-op
	}
	remoteSpeakingMonitors.delete(userId);
}

export function stopAllRemoteSpeakingMonitors(): void {
	for (const userId of remoteSpeakingMonitors.keys()) {
		stopRemoteSpeakingMonitor(userId);
	}
}

/**
 * A voice that comes over the server has no MediaStream to look at: the relay calls this for every piece of
 * sound that is loud enough (`loudAsSpeech`; the Linux app's own sound engine has a measure of its own).
 * The server names the speaker by number ("2"); the lists of people say "user-2".
 */
export function notifyRelayAudioActivity(from: string): void {
	heard(/^\d+$/.test(from) ? `user-${from}` : from);
}

export function startRemoteSpeakingMonitor(userId: string, stream: MediaStream): void {
	stopRemoteSpeakingMonitor(userId);

	const audioTrack = stream.getAudioTracks()[0];
	if (!audioTrack || audioTrack.readyState !== 'live') return;

	const ctx = ensureSpeakingAudioContext();
	if (!ctx) return;

	void ctx.resume().catch(() => undefined);

	const analyser = ctx.createAnalyser();
	analyser.fftSize = 1024;
	analyser.smoothingTimeConstant = 0.5;
	const source = ctx.createMediaStreamSource(stream);
	source.connect(analyser);
	const data = new Uint8Array(analyser.frequencyBinCount);

	const intervalId = window.setInterval(() => {
		if (audioTrack.readyState !== 'live' || !audioTrack.enabled || audioTrack.muted) return;
		analyser.getByteTimeDomainData(data);
		if (computeRms(data) > SPEAKING_RMS_THRESHOLD) heard(userId);
	}, SPEAKING_POLL_INTERVAL_MS);

	remoteSpeakingMonitors.set(userId, {
		intervalId,
		analyser,
		source,
		data
	});
}

export function stopLocalSpeakingMonitor(): void {
	if (!localSpeakingMonitor) {
		isLocalSpeaking.set(false);
		return;
	}
	clearInterval(localSpeakingMonitor.intervalId);
	try {
		retireStreamSource(localSpeakingMonitor.source);
		localSpeakingMonitor.analyser.disconnect();
	} catch {
		// no-op
	}
	localSpeakingMonitor = null;
	isLocalSpeaking.set(false);
}

export function startLocalSpeakingMonitor(stream: MediaStream): void {
	stopLocalSpeakingMonitor();

	const audioTrack = stream.getAudioTracks()[0];
	if (!audioTrack || audioTrack.readyState !== 'live') {
		isLocalSpeaking.set(false);
		return;
	}

	const ctx = ensureSpeakingAudioContext();
	if (!ctx) return;

	void ctx.resume().catch(() => undefined);

	const analyser = ctx.createAnalyser();
	analyser.fftSize = 1024;
	analyser.smoothingTimeConstant = 0.5;
	const source = ctx.createMediaStreamSource(stream);
	source.connect(analyser);
	const data = new Uint8Array(analyser.frequencyBinCount);

	const intervalId = window.setInterval(() => {
		if (audioTrack.readyState !== 'live' || !audioTrack.enabled || audioTrack.muted || get(isMuted) || get(isDeafened)) {
			isLocalSpeaking.set(false);
			return;
		}
		analyser.getByteTimeDomainData(data);
		isLocalSpeaking.set(computeRms(data) > SPEAKING_RMS_THRESHOLD);
	}, SPEAKING_POLL_INTERVAL_MS);

	localSpeakingMonitor = {
		intervalId,
		analyser,
		source,
		data
	};
}

// ============================================================================
// Audio Level Detection
// ============================================================================

interface AudioAnalyzer {
	context: AudioContext;
	analyzer: AnalyserNode;
	dataArray: Uint8Array;
	rafId: number | null;
	debounceTimer: number | null;
}

const audioAnalyzers = new Map<string, AudioAnalyzer>();

export function startAudioMonitoring(userId: string, stream: MediaStream, isLocal: boolean = false): void {
	// Don't monitor if already monitoring
	if (audioAnalyzers.has(userId)) return;

	const audioTrack = stream.getAudioTracks()[0];
	if (!audioTrack) return;

	try {
		const context = new AudioContext();
		const analyzer = context.createAnalyser();
		analyzer.fftSize = 512;
		analyzer.smoothingTimeConstant = 0.8;

		const source = context.createMediaStreamSource(stream);
		source.connect(analyzer);

		const dataArray = new Uint8Array(analyzer.frequencyBinCount);

		const analyzerState: AudioAnalyzer = {
			context,
			analyzer,
			dataArray,
			rafId: null,
			debounceTimer: null
		};

		audioAnalyzers.set(userId, analyzerState);

		let lastSpeaking = false;

		function checkAudioLevel() {
			analyzer.getByteFrequencyData(dataArray);

			// Calculate average volume
			const average = dataArray.reduce((sum, value) => sum + value, 0) / dataArray.length;
			const isSpeaking = average > SPEAKING_THRESHOLD;

			// Only update if state changed
			if (isSpeaking !== lastSpeaking) {
				// Clear existing debounce timer
				if (analyzerState.debounceTimer) {
					clearTimeout(analyzerState.debounceTimer);
				}

				// Debounce the update
				analyzerState.debounceTimer = window.setTimeout(() => {
					if (isLocal) {
						isLocalSpeaking.set(isSpeaking);
					} else {
						speakingUsers.update(users => {
							const newSet = new Set(users);
							if (isSpeaking) {
								newSet.add(userId);
							} else {
								newSet.delete(userId);
							}
							return newSet;
						});

						// Update the activeCalls store
						activeCalls.update(calls => {
							return calls.map(call => {
								if (call.userId === userId) {
									return { ...call, isSpeaking };
								}
								return call;
							});
						});
					}
					lastSpeaking = isSpeaking;
				}, SPEAKING_DEBOUNCE_MS);
			}

			analyzerState.rafId = requestAnimationFrame(checkAudioLevel);
		}

		checkAudioLevel();
		console.log(`[AudioMonitoring] Started monitoring for ${userId}`);
	} catch (error) {
		console.error(`[AudioMonitoring] Failed to start monitoring for ${userId}:`, error);
	}
}

export function stopAudioMonitoring(userId: string): void {
	const analyzerState = audioAnalyzers.get(userId);
	if (!analyzerState) return;

	if (analyzerState.rafId) {
		cancelAnimationFrame(analyzerState.rafId);
	}
	if (analyzerState.debounceTimer) {
		clearTimeout(analyzerState.debounceTimer);
	}
	analyzerState.context.close();
	audioAnalyzers.delete(userId);

	// Clean up speaking state
	speakingUsers.update(users => {
		const newSet = new Set(users);
		newSet.delete(userId);
		return newSet;
	});

	console.log(`[AudioMonitoring] Stopped monitoring for ${userId}`);
}
