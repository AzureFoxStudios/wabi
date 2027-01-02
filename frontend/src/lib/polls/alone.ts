import { veiled } from '$lib/hiddenWords';
import { firstPollSpot, withoutPoll } from './block';

/**
 * The poll people vote in and the words without it, for a place that draws the card beside the words. `poll` is empty
 * when there is none, or when it lies under a cover: nothing can be uncovered there, so nothing tells of it.
 */
export function pollAside(text: string): { poll: string; rest: string } {
	const source = firstPollSpot(text)?.source;
	return source !== undefined && firstPollSpot(veiled(text))?.source === source ? { poll: source, rest: withoutPoll(text) } : { poll: '', rest: text };
}

/** Which of these parts of a message holds its poll, by number; -1 when it is in none of them. Another one that looks the same takes no votes. */
export const partWithPoll = (parts: readonly string[], poll: string): number => (poll ? parts.findIndex((part) => firstPollSpot(part)?.source === poll) : -1);
