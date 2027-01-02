/** What the form for a poll decides, without the form (PollForm.svelte). */
import { asBlock, pollIn, readPoll, replacePoll, votedOn, type Poll } from './block';
import { blankPoll, type PollDraft } from './drafts';

/** What stands in the fields at first: the poll that is changed, or what was asked for just now, or what was typed here before. */
export function firstFields(poll: Poll | null, asked: string, kept?: Partial<PollDraft> | null): PollDraft {
	const blank = blankPoll();
	if (poll) return { ...blank, question: poll.question, answers: [...poll.answers], one: poll.one };
	return {
		question: asked || kept?.question || blank.question,
		answers: kept?.answers?.length ? [...kept.answers] : blank.answers,
		one: kept?.one !== false,
		ends: kept?.ends ?? blank.ends
	};
}

/** Why something is no poll, as a word of `poll.`. */
export type NoPoll = 'need_answers' | 'odd_question' | 'filter_broke' | 'gone';

/** The poll these fields make. What is not read back as it was typed would stay plain text in the chat. */
export function pollOf(fields: Pick<PollDraft, 'question' | 'answers' | 'one'>, ends: string | null): Poll | NoPoll {
	const question = fields.question.trim();
	const answers = fields.answers.map((answer) => answer.trim()).filter(Boolean);
	if (!question || answers.length < 2) return 'need_answers';
	// "One" or "- x" alone on its line is a setting or an answer.
	if (readPoll(`${question}\n- A\n- B`)?.question !== question) return 'odd_question';
	return pollIn(asBlock({ question, answers, one: fields.one, ends })) ?? 'need_answers';
}

/**
 * A poll through the word filter: its question and each answer on its own, or a covered sign could end the block or
 * join two answers. `locked`: its answers were voted on and are not touched. Null when the filter keeps it back, and
 * the person has been told.
 */
export function filterPoll(poll: Poll, locked: boolean, filter: (text: string) => string | null): Poll | NoPoll | null {
	const question = filter(poll.question);
	if (question === null) return null;
	const answers: string[] = [];
	for (const answer of poll.answers) {
		const kept = locked ? answer : filter(answer);
		if (kept === null) return null;
		answers.push(kept);
	}
	const next = { ...poll, question: question.trim(), answers: answers.map((answer) => answer.trim()) };
	const read = pollIn(asBlock(next));
	return read && read.question === next.question && read.answers.length === next.answers.length ? read : 'filter_broke';
}

/** The message a poll stands in, as it is now. */
export interface PollRow {
	text?: string | null;
	reactions?: Record<string, string[]> | null;
}

/** The poll to save: with the answers people have voted on, also when the first vote came while the form was open. */
export function lockedTo(row: PollRow, next: Poll): Poll {
	const now = votedOn(row.reactions) ? pollIn(row.text ?? '') : null;
	return now ? { ...next, answers: now.answers, one: now.one } : next;
}

/** The words of the message with this poll in it. Null when the message is not here, or has no poll: then nothing is saved over it. */
export const changedWords = (row: PollRow | undefined, next: Poll): string | null =>
	row?.text && pollIn(row.text) ? replacePoll(row.text, next) : null;
