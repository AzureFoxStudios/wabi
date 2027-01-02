/** "When can you?" as the server tells it, and what follows from it. Nothing here asks the server or the screen. */
import { beginners, HALF, halvesFor, offersByNumber, offersOf, unpacked, type Free, type Offer, type PersonHours, type Span } from './hours';
import type { Meeting } from './meeting';

interface SentHours { userId: number; free: string; utcOffsetMinutes: number }
/** It has the number of the meeting it becomes. */
export interface Question extends Span {
	meetingId: string;
	channelId: string;
	title: string;
	note: string;
	/** Empty: whoever is in the room. */
	askedUserIds: number[];
	lengthMinutes: number;
	voiceChannelId: string | null;
	keepMillis: number | null;
	showsNames: boolean;
	createdByUserId: number;
	createdAtMicros: number;
	mayTake: boolean;
	mayThrowAway: boolean;
	/** False: others were asked, and the reader learns nothing of what they said. */
	mayAnswer: boolean;
	/** The reader's own. Null: no answer yet. */
	mine?: string | null;
	answered?: number;
	/** So many of those asked by name are still here and have not answered. Null: the whole room was asked. */
	missing?: number | null;
	/** Who they are, when names are shown. */
	waitsFor?: number[] | null;
	/** Who can when, or only how many could begin at each half hour. */
	hours?: SentHours[];
	counts?: number[];
}
/** What was marked here and has not reached the server yet. */
export interface Given { channelId: string; free: string; utcOffsetMinutes: number; pressedAtMillis: number }
export type Planned = Meeting | Question;
export const isQuestion = (one: Planned): one is Question => 'halves' in one;

export const isOpen = (question: Question, now: number) => now < question.firstMillis + question.halves * HALF;
const mineOf = (question: Question): Free | null => (question.mine == null ? null : unpacked(question.mine, question.halves));
const needed = (question: Question) => halvesFor(question.lengthMinutes);
const peopleOf = (question: Question): PersonHours[] => (question.hours ?? []).map((person) => ({ ...person, free: unpacked(person.free, question.halves) }));

/** How many others could begin at each half hour. */
export function othersIn(question: Question, me: number | null): number[] {
	if (question.hours) return beginners(peopleOf(question).filter((person) => person.userId !== me).map((person) => person.free), question, needed(question));
	const mine = mineOf(question);
	const own = mine ? beginners([mine], question, needed(question)) : [];
	return (question.counts ?? []).map((count, half) => Math.max(0, count - (own[half] ?? 0)));
}

/** With what was marked here laid over it. */
export function withGiven(question: Question, given: Given | undefined, me: number | null): Question {
	if (!given || me === null || !question.mayAnswer) return question;
	const own = beginners([unpacked(given.free, question.halves)], question, needed(question));
	return {
		...question,
		mine: given.free,
		answered: (question.answered ?? 0) + (question.mine == null ? 1 : 0),
		...(question.missing && question.mine == null && question.askedUserIds.includes(me) ? { missing: question.missing - 1, waitsFor: question.waitsFor?.filter((id) => id !== me) } : {}),
		...(question.hours ? { hours: [...question.hours.filter((person) => person.userId !== me), { userId: me, free: given.free, utcOffsetMinutes: given.utcOffsetMinutes }] }
			: { counts: othersIn(question, me).map((count, half) => count + own[half]) })
	};
}

export const offersFor = (question: Question, now: number): Offer[] =>
	question.hours ? offersOf(peopleOf(question), question, question.lengthMinutes, now) : offersByNumber(question.counts ?? [], question, question.lengthMinutes, now);

/** How many that is in the end. Whoever asked and has not answered is not counted on. Null: nobody knows how many a whole room is. */
export const expected = (question: Question) => (question.missing == null ? null : (question.answered ?? 0) + question.missing);
export const allAnswered = (question: Question) => question.missing === 0;

/** What a question wants from the reader: their hours, or that they pick one. */
export const wants = (question: Question): 'hours' | 'pick' | null =>
	question.mayAnswer && question.mine == null ? 'hours' : question.mayTake && allAnswered(question) ? 'pick' : null;

export type QuestionNews = { kind: 'when' | 'all_answered'; question: Question };
/** What I should hear of. Told once on a device; the book sees to that. */
export function questionNewsFor(questions: readonly Question[], me: number, now: number): QuestionNews[] {
	return questions.filter((question) => isOpen(question, now)).flatMap((question): QuestionNews[] => {
		if (question.createdByUserId === me) return allAnswered(question) ? [{ kind: 'all_answered', question }] : [];
		return question.mine == null && question.askedUserIds.includes(me) ? [{ kind: 'when', question }] : [];
	});
}
