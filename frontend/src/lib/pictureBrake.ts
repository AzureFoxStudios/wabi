/**
 * pictureBrake.ts: how much room the pictures of a call get, so that the voice never has to wait for them.
 * On a strained line a picture gets smaller first, then it is one now and then, then there is none; when the
 * line has been quiet for a while it comes back bit by bit. No clocks and no browser in here.
 */

export type PictureKind = 'camera' | 'screen';

export interface PictureStep {
	width: number;
	height: number;
	fps: number;
	/** Kilobits a second for the encoder, at most and at least. */
	most: number;
	least: number;
}

/** A camera gets smaller. */
const CAMERA: PictureStep[] = [
	{ width: 640, height: 360, fps: 24, most: 460, least: 300 },
	{ width: 480, height: 270, fps: 20, most: 300, least: 150 },
	{ width: 320, height: 180, fps: 12, most: 150, least: 60 },
	{ width: 320, height: 180, fps: 6, most: 60, least: 35 },
	{ width: 320, height: 180, fps: 1, most: 20, least: 12 }
];
/** A screen keeps its size, because text on it has to stay readable, and moves less. */
const SCREEN: PictureStep[] = [
	{ width: 1280, height: 720, fps: 12, most: 900, least: 450 },
	{ width: 1280, height: 720, fps: 8, most: 450, least: 200 },
	{ width: 1280, height: 720, fps: 4, most: 200, least: 90 },
	{ width: 1280, height: 720, fps: 2, most: 90, least: 40 },
	{ width: 1280, height: 720, fps: 0.5, most: 40, least: 20 }
];
export const STEPS: Record<PictureKind, PictureStep[]> = { camera: CAMERA, screen: SCREEN };

/** Bytes of words around each piece on its way; the picture itself becomes a third larger as text. */
export const PIECE_WORDS = 300;
/** Bytes a second on the line for each kilobit a second of picture. */
export const PER_KILOBIT = 1000 / 8 * 4 / 3;
const onTheLine = (step: PictureStep, kilobits: number) => kilobits * PER_KILOBIT + step.fps * PIECE_WORDS;
export const roomNeeded = (step: PictureStep): number => onTheLine(step, step.least);
export const roomUsed = (kind: PictureKind): number => onTheLine(STEPS[kind][0], STEPS[kind][0].most);

/** A better step than the one in use has to fit with this to spare, or the picture would go to and fro. */
const TO_SPARE = 1.15;
/** The sound of a shared screen, in bytes a second on the line: as much as a voice. It counts as a part of the picture. */
export const SCREEN_SOUND = 15_500;
/** So much and it is this step, whatever it was before. */
export const roomFor = (step: PictureStep): number => roomNeeded(step) * TO_SPARE;

/** The best step for so many bytes a second, and the kilobits it may use; null when there is no room for any.
 *  `before`: the step in use, null for none. */
export function stepFor(kind: PictureKind, room: number, before?: PictureStep | null): { step: PictureStep; kilobits: number } | null {
	const steps = STEPS[kind], used = before ? steps.indexOf(before) : before === null ? steps.length : 0;
	const step = steps.find((step, i) => room >= (i >= used ? roomNeeded(step) : roomFor(step)));
	return step ? { step, kilobits: Math.round(Math.max(step.least, Math.min(step.most, (room - step.fps * PIECE_WORDS) / PER_KILOBIT))) } : null;
}

/** What somebody is told about a picture. */
export type PictureWeakness = 'small' | 'still' | 'off';
export function weaknessOf(kind: PictureKind, step: PictureStep | null): PictureWeakness | null {
	if (!step) return 'off';
	if (step.fps <= 1) return 'still';
	return STEPS[kind].indexOf(step) >= 2 ? 'small' : null;
}

/** The screen comes first: the camera gets what it leaves, and a third at most while there is too little for both. */
export function shareOf(kind: PictureKind, room: number, live: readonly PictureKind[]): number {
	if (live.length < 2) return room;
	const camera = Math.min(roomUsed('camera'), Math.max(room * 0.3, room - roomUsed('screen')));
	return kind === 'camera' ? camera : room - camera;
}

/** So much for each person's pictures, so that all are no more than `room` together. Who cannot go below their `least` takes
 *  it from the others. */
export function shareOfEach(room: number, leasts: readonly number[]): number {
	const left = [...leasts].sort((a, b) => a - b);
	while (left.length > 1 && left[left.length - 1] > room / left.length) room -= left.pop()!;
	return room / Math.max(1, left.length);
}

const AFTER_A_CUT_MS = 1_500;
const FIRST_CALM_MS = 4_000;
const LONGEST_CALM_MS = 30_000;
/** A cut so soon after a step up says that the step up was too much. */
const TOO_SOON_MS = 10_000;

/** Bytes a second something may use: less at once when the line is strained, more bit by bit when it has been calm
 *  for a while. After a step up that did not hold it waits twice as long before the next one. */
export class Allowance {
	private strained = 0;
	private cutAt = -Infinity;
	private calmSince = -Infinity;
	private raisedAt = -Infinity;
	private calmFor = FIRST_CALM_MS;
	private lookedAt = -Infinity;

	/** `growth`: so many times as much after half a second of being raised. */
	constructor(public value: number, public least: number, public most: number, private readonly growth: number) {}

	/** A few times a second; says whether it was too much and is less now. `strain`: 0 for none, 2 when it is so bad that
	 *  one look is enough. `carries`: the bytes a second that get through now, when that is known. */
	look(now: number, strain: 0 | 1 | 2, carries = Infinity): boolean {
		const since = Math.min(1_000, now - this.lookedAt);
		this.lookedAt = now;
		this.value = Math.min(this.value, this.most);
		if (strain) {
			this.strained += strain;
			if (this.strained < 2 || now - this.cutAt < AFTER_A_CUT_MS) return false;
			// Only the first cut after a step up says something about that step.
			if (this.cutAt !== -Infinity && this.raisedAt > this.cutAt) this.calmFor = now - this.raisedAt < TOO_SOON_MS ? Math.min(LONGEST_CALM_MS, this.calmFor * 2) : FIRST_CALM_MS;
			this.atMost(Math.min(this.value * 0.7, carries * 0.9));
			this.cutAt = this.calmSince = now;
			this.strained = 0;
			return true;
		}
		this.strained = 0;
		if (this.value < this.most && now - this.calmSince >= this.calmFor) {
			this.value = Math.min(this.most, this.value * this.growth ** (since / 500));
			this.raisedAt = now;
		}
		return false;
	}

	atMost(value: number): void { this.value = Math.max(this.least, Math.min(this.value, value)); }

	/** After a time without anything: whether this much is all right shows only from now on. */
	goesOn(now: number): void { this.calmSince = now; }
}
