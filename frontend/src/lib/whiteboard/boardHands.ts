import { get, writable } from 'svelte/store';

// Who draws, and who only moves the board. A mouse and a pen draw. A finger does until a pen has touched the board:
// from then on it moves the board, and the hand that rests on the glass does nothing.

/** A pen has touched a board since this page was opened. */
export const penSeen = writable(false);

const KEPT = 'wabi:board:fingers', TOLD = 'wabi:board:fingers-told';
const read = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string): void => { try { localStorage.setItem(key, value); } catch { /* then until the page is left */ } };
/** With a pen at hand fingers draw as well, because this person wants it on this device. */
export const fingersDraw = writable(read(KEPT) === 'draw');
export function setFingersDraw(on: boolean): void {
	fingersDraw.set(on);
	write(KEPT, on ? 'draw' : 'move');
}
let told = read(TOLD) !== null;
/** Whether to say why a finger no longer draws. Once is enough. */
export function firstToMove(): boolean {
	if (told) return false;
	told = true;
	write(TOLD, 'yes');
	return true;
}

/** So long after the pen left, a hand that comes down is still the one that writes. */
const RESTS_MS = 400;
/** How far a finger may go, on screen, before it draws. Until then a second one can come, and nothing has happened yet. */
export const FINGER_STARTS = 6;
/** Something that is no older than this when a second finger comes was the first half of two fingers. */
export const HALF_MS = 300;

type Press = Pick<PointerEvent, 'pointerType' | 'pointerId' | 'isPrimary'>;

export function createHands(now: () => number = () => performance.now()) {
	let penDown = false, penLeft = -Infinity;
	/** What lies on the glass without meaning it, and the other fingers there. */
	const resting = new Set<number>(), fingers = new Set<number>();
	return {
		/** To be asked at every press, before anything else is. Whether it may move and zoom the board: never with a pen, and never a resting hand. */
		pressed({ pointerType, pointerId, isPrimary }: Press): boolean {
			if (pointerType === 'pen') {
				penDown = true;
				penSeen.set(true);
				for (const finger of fingers) resting.add(finger);
				fingers.clear();
				return false;
			}
			if (pointerType !== 'touch') return true;
			const writing = penDown || now() - penLeft <= RESTS_MS;
			// The first finger on the glass: whoever was not seen leaving has left.
			if (isPrimary && !writing) { resting.clear(); fingers.clear(); }
			const rests = writing || resting.size > 0;
			(rests ? resting : fingers).add(pointerId);
			return !rests;
		},
		left({ pointerType, pointerId }: Pick<PointerEvent, 'pointerType' | 'pointerId'>): void {
			if (pointerType === 'pen') [penDown, penLeft] = [false, now()];
			resting.delete(pointerId);
			fingers.delete(pointerId);
		},
		/** The hand that writes lies on the glass. */
		resting: (): boolean => penDown || resting.size > 0,
		/** Whether this finger moves the board instead of using the tool. `draws`: the tool leaves something on the board or takes something off. */
		onlyMoves: ({ pointerType }: Pick<PointerEvent, 'pointerType'>, draws: boolean): boolean => pointerType === 'touch' && draws && get(penSeen) && !get(fingersDraw)
	};
}

/** The other end of a pen. */
export const isEraserEnd = ({ pointerType, button, buttons }: Pick<PointerEvent, 'pointerType' | 'button' | 'buttons'>): boolean => pointerType === 'pen' && (button === 5 || (buttons & 32) !== 0);
