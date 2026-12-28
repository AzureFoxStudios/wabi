/**
 * What a shared card says at a glance besides its title: the things that stop it (signals) and how
 * far its checklist is. Read from the saved card alone and pure, so it is tested without a browser.
 *
 * A signal is one line under the title: a mark, a word and the reason. Another kind of signal (a card
 * that waits for another card, for one) is one more entry in the list; the card draws what it is given.
 */
import { calendarDay, isClosedStatus } from './plannerBoard';
import type { ProjectCard } from './sharedCards';

export type CardSignal = {
	id: string;
	/** The mark's colour: something is in the way, or somebody has to answer. */
	tone: 'danger' | 'accent';
	word: string;
	text: string;
	/** A short addition in mono, like the day an answer is needed by. */
	when?: string;
};
export type CardFace = { signals: CardSignal[]; steps: { done: number; total: number } | null };

/** The words come from the caller, in the reader's language. */
export type CardFaceWords = { blocked: string; decision: string; answerBy: (date: string) => string };

/** Finished and set-aside cards say nothing here: an old obstacle is no news. */
export function cardFace(card: Pick<ProjectCard, 'status' | 'checklist' | 'blockedReason' | 'decision'>, words: CardFaceWords, locale?: string): CardFace {
	if (isClosedStatus(card.status)) return { signals: [], steps: null };
	const signals: CardSignal[] = [];
	const reason = card.blockedReason?.trim();
	if (reason) signals.push({ id: 'blocked', tone: 'danger', word: words.blocked, text: reason });
	if (card.decision) {
		const by = card.decision.deadlineMillis;
		const date = by == null ? '' : new Date(calendarDay(by)).toLocaleDateString(locale, { month: 'short', day: 'numeric' });
		signals.push({ id: 'decision', tone: 'accent', word: words.decision, text: card.decision.question, ...(date ? { when: words.answerBy(date) } : {}) });
	}
	const list = card.checklist ?? [];
	return { signals, steps: list.length ? { done: list.filter((item) => item.done).length, total: list.length } : null };
}
