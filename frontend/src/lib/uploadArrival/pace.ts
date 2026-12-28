/**
 * How far a picture is shown, given how far it was sent.
 *
 * Bytes are reported in steps of 1 MiB (uploadResumable.ts), so a photo jumps from 0 to 33 to 67 %.
 * The picture glides instead: after a step it moves on at the speed the last step took, always
 * behind what was really sent and never ahead of it.
 */
import { clamp01, smooth } from './fields';

/** A picture is not shown finished before its message is on its way; until then this much at most. */
export const NOT_YET = 0.94;
/** The quickest a picture arrives from nothing, so that a small file on a fast line is still seen. */
export const QUICKEST_MS = 660;
const SLOWEST_STEP_MS = 6000;

/** One file of an upload: the share of it that was sent, and whether the upload has moved past it. */
export interface Sent { share: number; past: boolean }

/** Files go up one after another, so file `index` of `count` has its turn at that part of the whole (0..100). */
export function sentOf(overall: number, index: number, count: number): Sent {
	const turn = (overall / 100) * Math.max(1, count) - index;
	// Sums of thirds and sevenths are off by a hair; a hair is not a started file.
	return { share: turn > 1 - 1e-6 ? 1 : turn < 1e-6 ? 0 : turn, past: turn > 1 + 1e-6 };
}

/** Where the picture of a file may go: all of it only when the upload is past the file. */
export const aimOf = (sent: Sent): number => (sent.past ? 1 : sent.share * NOT_YET);

/** Moves what is shown towards an aim. */
export class Glide {
	shown = 0;
	private aim = 0;
	private speed = 0;
	private wanted = 0;
	private lastStep: number | null = null;

	/** `now` in milliseconds. An aim behind what is shown (the upload was stopped) runs back quickly. */
	to(aim: number, now: number): void {
		const next = clamp01(aim);
		if (next === this.aim && this.lastStep !== null) return;
		const took = this.lastStep === null ? 0 : now - this.lastStep;
		const span = Math.min(SLOWEST_STEP_MS, Math.max(260, took));
		this.aim = next;
		this.lastStep = now;
		this.wanted = next < this.shown ? 1 / 420 : Math.min(1 / QUICKEST_MS, (next - this.shown) / span);
	}

	/** One frame of `ms`; true while there is more to come. */
	step(ms: number): boolean {
		const left = this.aim - this.shown;
		if (left === 0) { this.speed = 0; return false; }
		this.speed += (this.wanted - this.speed) * Math.min(1, ms / 110);
		const move = this.speed * ms;
		if (Math.abs(left) <= move + 0.0005) { this.shown = this.aim; return false; }
		this.shown += left > 0 ? move : -move;
		return true;
	}
}

/** How long the rest takes once the message is on its way: 0.66 s from nothing, a moment from nearly there. */
export const landingMs = (shown: number): number => 240 + (QUICKEST_MS - 240) * (1 - clamp01(shown));
/** What is shown `ms` after landing began at `from`. */
export const landing = (from: number, ms: number): number => from + (1 - from) * smooth(ms / landingMs(from));
