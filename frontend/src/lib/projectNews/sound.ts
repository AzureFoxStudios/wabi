/** Pictures that come in one after the other climb a scale, one note each. Made on the spot, no sound file. */
import { get } from 'svelte/store';
import { activeCallSessionId, callMode } from '../callingStateStores';
import { getNotificationVolume } from '../notificationSettings';
import { calm, newsChoice, type NewsStyle } from './choice';
import { speed } from './pace';

const MAJOR = [0, 2, 4, 5, 7, 9, 11];
/** C4, and up the major scale from there. */
export const hz = (step: number) => 261.63 * 2 ** (Math.floor(step / 7) + MAJOR[step % 7] / 12);
/**
 * The notes for picture `n`. Past an octave and a half the low ones come back in underneath and the high
 * ones fade, so a hundred pictures still climb and none of them squeaks.
 */
export function notes(n: number): { step: number; share: number }[] {
	const found = [];
	let left = 1, step = n;
	while (step >= 7 && left > 0.02) {
		const share = left * (step <= 10 ? 1 : Math.max(0, 1 - (step - 10) / 11));
		if (share > 0.02) found.push({ step, share });
		left -= share;
		step -= 7;
	}
	if (left > 0.02) found.push({ step, share: left });
	return found;
}
/** This many make a run that ends on its home chord. */
const RUN = 5;
const HOME = [7, 9, 11, 14];

let audio: AudioContext | null = null;
let out: AudioNode | null = null;
/** A browser lets a page be heard only after somebody pressed something in it. */
function ready(): AudioContext | null {
	if (!get(newsChoice).sound || get(calm) || document.hidden || get(activeCallSessionId) || get(callMode)) return null;
	if (!getNotificationVolume() || navigator.userActivation?.hasBeenActive === false) return null;
	try {
		if (!audio) {
			audio = new AudioContext();
			out = audio.createDynamicsCompressor();
			out.connect(audio.destination);
		}
		if (audio.state === 'suspended') void audio.resume().catch(() => {});
		return audio;
	} catch { return null; }
}

function tone(context: AudioContext, pitch: number, at: number, seconds: number, volume: number, type: OscillatorType = 'sine', attack = 0.004): void {
	const source = context.createOscillator(), gain = context.createGain();
	source.type = type;
	source.frequency.value = pitch;
	gain.gain.setValueAtTime(0.0001, at);
	gain.gain.exponentialRampToValueAtTime(Math.max(volume * getNotificationVolume(), 0.0002), at + attack);
	gain.gain.exponentialRampToValueAtTime(0.0001, at + seconds);
	source.connect(gain).connect(out!);
	source.start(at);
	source.stop(at + seconds + 0.02);
}
/** A picture that is written, that lands or that is turned over does not sound the same. */
const VOICE: Record<NewsStyle, (context: AudioContext, pitch: number, at: number, volume: number) => void> = {
	write: (context, pitch, at, volume) => { tone(context, pitch, at, 0.5, volume * 0.7, 'sine', 0.02); tone(context, pitch * 2, at, 0.35, volume * 0.25, 'sine', 0.02); },
	drop: (context, pitch, at, volume) => { tone(context, pitch, at, 0.32, volume); tone(context, pitch * 4, at, 0.07, volume * 0.35); },
	flip: (context, pitch, at, volume) => { tone(context, pitch, at, 0.2, volume * 0.8, 'triangle', 0.002); tone(context, pitch * 3, at, 0.03, volume * 0.3, 'square', 0.001); }
};

/** Two Discussions can show one picture; it is heard once. */
const heard = new Set<string>();
let last = 0;
/** Picture `n` of a run touches down `after` milliseconds from now. */
export function climb(id: string, n: number, after: number): void {
	if (heard.has(id)) return;
	heard.add(id);
	const context = ready();
	if (!context) return;
	const { style } = get(newsChoice);
	last = Math.max(context.currentTime + after / 1000, last + 0.035);
	const volume = 0.33 * Math.max(0.45, speed(n));
	for (const { step, share } of notes(n)) VOICE[style](context, hz(step), last, volume * share);
}
/** The run is over. */
export function settle(n: number): void {
	const context = n >= RUN ? ready() : null;
	if (!context) return;
	const at = Math.max(context.currentTime, last) + 0.12;
	HOME.forEach((step, index) => VOICE[get(newsChoice).style](context, hz(step), at + index * 0.045, 0.18));
}
