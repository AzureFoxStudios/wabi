// How a call sounds at the other end: how late a sound comes out there, and how much of it never does.
// Whoever is listened to "speaks" tones: another one every quarter of a second, by the clock. There are 48 of them,
// so each can be told from the ones around it for eleven seconds. All pages of a check go by the same clock.

export const TONES = { every: 250, long: 200, pitches: 48 };

/** Runs in the page of whoever speaks, before the app does: the microphone hears the tones and nothing else. */
export function playTones({ every, long, pitches }) {
	const media = navigator.mediaDevices, real = media?.getUserMedia.bind(media);
	if (!media) return;
	let microphone;
	const listen = () => {
		const context = new AudioContext({ sampleRate: 48_000 }), out = context.createMediaStreamDestination();
		let next = 0;
		const plan = () => {
			const now = Date.now(), ahead = context.currentTime - now / 1000;
			for (next = Math.max(next, Math.ceil((now + 50) / every)); next * every < now + 1500; next++) {
				const from = next * every / 1000 + ahead, to = from + long / 1000, tone = context.createOscillator(), loud = context.createGain();
				tone.frequency.value = 500 + 45 * (next * 19 % pitches);
				loud.gain.setValueAtTime(0, from); loud.gain.linearRampToValueAtTime(0.3, from + 0.005);
				loud.gain.setValueAtTime(0.3, to - 0.005); loud.gain.linearRampToValueAtTime(0, to);
				tone.connect(loud).connect(out);
				tone.start(from); tone.stop(to);
			}
		};
		plan();
		setInterval(plan, 500);
		return out.stream.getAudioTracks()[0];
	};
	media.getUserMedia = async (want) => {
		if (!want?.audio) return real(want);
		const heard = (microphone ??= listen()).clone();
		return new MediaStream([heard, ...(want.video ? (await real({ video: want.video })).getVideoTracks() : [])]);
	};
}

/**
 * Runs in the page of whoever listens: everything it plays, for `ms`. How late the tones come, in ms (`middle`, the worst
 * of twenty, the worst of all), how many of 100 are `missing`, and the longest silence.
 */
export async function hearTones({ every, long, pitches, ms }) {
	const ears = `registerProcessor('ears', class extends AudioWorkletProcessor {
		constructor() { super(); this.kept = new Float32Array(400); this.length = this.sum = this.count = 0; }
		process([[sound]]) {
			for (let i = 0; i < 128; i++) {
				this.sum += sound ? sound[i] : 0;
				if (++this.count < 6) continue;
				this.kept[this.length++] = this.sum / 6; this.sum = this.count = 0;
				if (this.length === this.kept.length) { this.port.postMessage({ until: currentTime + (i + 1) / sampleRate, sound: this.kept.slice() }); this.length = 0; }
			}
			return true;
		}
	})`;
	const module = URL.createObjectURL(new Blob([ears], { type: 'text/javascript' }));
	const context = new AudioContext({ sampleRate: 48_000 }), pieces = [];
	const attach = async (at, ...from) => {
		await at.audioWorklet.addModule(module);
		const ear = new AudioWorkletNode(at, 'ears', { channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1] });
		ear.port.onmessage = ({ data }) => pieces.push({ ...data, came: Date.now() });
		for (const node of from) node.connect(ear);
		ear.connect(at.destination); // silent, and it runs only when it goes somewhere
		return () => { for (const node of from) node.disconnect(ear); ear.disconnect(); ear.port.onmessage = null; };
	};
	// Straight between two people a voice plays in an <audio>, through the server it comes out of the graph.
	const voices = [...document.querySelectorAll('.remote-audio-sink audio')].filter((audio) => !audio.muted && !audio.paused && audio.srcObject?.getAudioTracks().length);
	const graph = voices.length ? null : (await import('/src/lib/callAudioGraph.ts')).ensureCallAudioGraph();
	const stop = voices.length ? await attach(context, ...voices.map((audio) => context.createMediaStreamSource(audio.srcObject))) : await attach(graph.ctx, graph.master);
	await new Promise((resolve) => setTimeout(resolve, ms));
	stop();
	void context.close();
	if (!pieces.length) return { heard: 0 };

	// The clock of the sound against the clock of the page: the piece that was handed over fastest says it best. Asked for every
	// piece anew, half a second around it: on a busy machine the sound stops for a moment, and all that comes later is later.
	const RATE = 8000, HOP = 80, WINDOW = 200, PIECE = 400;
	const sound = new Float32Array(pieces.length * PIECE);
	pieces.forEach((piece, i) => sound.set(piece.sound, i * PIECE));
	const ahead = pieces.map((piece) => Math.max(...pieces.filter(({ came }) => Math.abs(came - piece.came) <= 500).map(({ until, came }) => until - came / 1000)));
	const timeOf = (sample) => { const i = Math.min(pieces.length - 1, Math.floor(sample / PIECE)); return (pieces[i].until - ((i + 1) * PIECE - sample) / RATE - ahead[i]) * 1000; };
	const began = timeOf(0);
	const turns = Array.from({ length: pitches }, (_, pitch) => 2 * Math.cos(2 * Math.PI * (500 + 45 * pitch) / RATE));
	const frames = [];
	for (let from = 0; from + WINDOW <= sound.length; from += HOP) {
		let energy = 0;
		for (let i = from; i < from + WINDOW; i++) energy += sound[i] ** 2;
		let best = -1, most = 0;
		if (energy / WINDOW > 1e-5) for (let pitch = 0; pitch < pitches; pitch++) {
			let one = 0, two = 0;
			for (let i = from; i < from + WINDOW; i++) { const now = sound[i] + turns[pitch] * one - two; two = one; one = now; }
			const power = one * one + two * two - turns[pitch] * one * two;
			if (power > most) [best, most] = [pitch, power];
		}
		frames.push({ from, at: timeOf(from + WINDOW / 2), pitch: most * 2 / WINDOW > 0.4 * energy ? best : -1 });
	}
	const all = [], ofPitch = Map.groupBy(frames.filter(({ pitch }) => pitch >= 0), ({ pitch }) => pitch);
	// On a busy machine the sound cards that a browser makes up for itself do not keep time: a tone can seem to come early.
	const around = pitches * every, EARLY = 1000;
	for (let number = Math.floor((began - around) / every); number * every < frames.at(-1).at; number++) {
		const at = number * every, seen = (ofPitch.get(number * 19 % pitches) ?? []).filter((frame) => frame.at >= at - EARLY && frame.at < at + around - EARLY);
		if (seen.length * HOP / RATE * 1000 >= long * 0.4) all.push({ number, late: Math.round(seen[0].at - at) });
	}
	const late = all.map((one) => one.late).sort((a, b) => a - b), part = (share) => late[Math.min(late.length - 1, Math.floor(late.length * share))] ?? null;
	const loud = [0, ...frames.filter(({ pitch }) => pitch >= 0).map(({ from }) => from), frames.at(-1).from]; // by the clock of the sound: a pause of the machine is none of the voice
	return {
		heard: all.length, middle: part(0.5), worst5: part(0.95), worst: part(1),
		missing: all.length ? Math.round(100 * (1 - all.length / (all.at(-1).number - all[0].number + 1))) : 100,
		silence: Math.round(Math.max(...loud.slice(1).map((from, i) => from - loud[i])) / RATE * 1000)
	};
}
