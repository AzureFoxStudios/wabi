/** Each WebRTC destination owns a clone of the processed microphone track.
 * Mute/routing uses track.enabled synchronously, not fallible setParameters.
 * The original stays available to local monitoring/recording and the relay.
 */
interface MicrophoneSender {
	/** What goes out here, or would if it did not rest. */
	track: MediaStreamTrack;
	pending: Set<MediaStreamTrack>;
	enabled: boolean;
	rests: boolean;
	closed: boolean;
	queue: Promise<void>;
}
const microphones = new WeakMap<RTCRtpSender, MicrophoneSender>();

export function addPeerMicrophone(pc: RTCPeerConnection, source: MediaStreamTrack, stream: MediaStream): RTCRtpSender {
	const track = source.clone();
	track.enabled = false; // fail closed until this destination's routing is applied
	try {
		const sender = pc.addTrack(track, stream);
		microphones.set(sender, { track, pending: new Set(), enabled: false, rests: false, closed: false, queue: Promise.resolve() });
		return sender;
	} catch (error) { track.stop(); throw error; }
}

export function gatePeerMicrophone(pc: RTCPeerConnection, enabled: boolean): void {
	for (const sender of pc.getSenders()) {
		const state = microphones.get(sender);
		if (!state || state.closed) continue;
		state.enabled = enabled;
		state.track.enabled = enabled;
		for (const track of state.pending) track.enabled = enabled;
	}
}

/**
 * Nothing of the microphone goes over this connection while it rests, not even silence: that takes room as well. Firefox goes
 * on sending when it is only told that this encoding is not active, so the track is taken out. Muting does not wait for that.
 */
export function restPeerMicrophone(pc: RTCPeerConnection, rests: boolean): void {
	for (const sender of pc.getSenders()) {
		const state = microphones.get(sender);
		if (!state || state.closed || state.rests === rests) continue;
		state.rests = rests;
		state.queue = state.queue.then(async () => {
			if (!state.closed) await sender.replaceTrack(state.rests ? null : state.track);
		}).catch(() => { state.rests = !rests; }); // whoever asks again tries again
	}
}

/** The sender of the microphone, also while it rests and has no track. */
export const microphoneOf = (pc: RTCPeerConnection): RTCRtpSender | undefined => pc.getSenders().find((sender) => microphones.has(sender));

export function replacePeerMicrophone(sender: RTCRtpSender, source: MediaStreamTrack): Promise<void> {
	const state = microphones.get(sender);
	if (!state || state.closed) return Promise.reject(new Error('Microphone sender no longer owned'));
	const next = source.clone();
	next.enabled = state.enabled;
	state.pending.add(next);
	const run = state.queue.then(async () => {
		if (state.closed) return;
		try {
			if (!state.rests) await sender.replaceTrack(next);
			if (!state.closed) {
				state.track.stop();
				state.track = next;
			}
		} catch (error) {
			// Do not silently keep transmitting the old selected device after
			// replacement failed. The caller reports the failed update.
			state.track.enabled = false;
			state.track.stop();
			throw error;
		} finally {
			state.pending.delete(next);
			if (state.closed || state.track !== next) next.stop();
		}
	});
	state.queue = run.catch(() => {});
	return run;
}

export function releasePeerMicrophones(pc: RTCPeerConnection): void {
	for (const sender of pc.getSenders()) {
		const state = microphones.get(sender);
		if (!state) continue;
		state.closed = true;
		state.track.enabled = false;
		state.track.stop();
		for (const track of state.pending) { track.enabled = false; track.stop(); }
		state.pending.clear();
		microphones.delete(sender);
	}
}
