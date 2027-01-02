import { ComposerDraftMemory } from '$lib/composerDrafts';
import { composerDraftRealm } from '$lib/composerDraftState';
import { DraftShelf } from '$lib/draftShelf';
import type { PollEnds } from './block';

export interface PollDraft {
	question: string;
	answers: string[];
	one: boolean;
	ends: PollEnds;
}

const empty = (): PollDraft => ({ question: '', answers: ['', ''], one: true, ends: 'never' });

const wordsIn = (draft: PollDraft): PollDraft => ({
	question: String(draft.question ?? ''),
	answers: Array.isArray(draft.answers) ? draft.answers.map((answer) => String(answer ?? '')) : ['', ''],
	one: draft.one !== false,
	ends: (['never', 'hour', 'tomorrow', 'days3', 'week'] as PollEnds[]).includes(draft.ends) ? draft.ends : 'never'
});

export const pollDrafts = new ComposerDraftMemory<PollDraft>(
	composerDraftRealm,
	new DraftShelf<PollDraft>(
		'poll',
		(draft) => {
			const words = wordsIn(draft);
			return words.question.trim() || words.answers.some((answer) => answer.trim()) ? words : null;
		},
		(words: PollDraft) => {
			if (typeof words?.question !== 'string') throw new Error('damaged');
			return wordsIn(words);
		}
	)
);

export const blankPoll = empty;
