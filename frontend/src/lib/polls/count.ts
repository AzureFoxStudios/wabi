import type { Poll } from './block';
import { voteIndex, VOTE_IDS } from './block';

export { voteIndex, isPollVote, VOTE_IDS } from './block';

export const voteId = (index: number): string => VOTE_IDS[index] ?? '';

/** Who pressed which sign, as a message carries it. */
export type Reactions = Record<string, string[]>;

export interface VoteTally {
	voters: string[][];
	counts: number[];
	total: number;
	leaders: number[];
}

const identity = (id: string) => (/^\d+$/.test(id) ? `user-${id}` : id);

/**
 * Count the votes on a poll. In a one-answer poll a person with two votes keeps
 * the lowest answer, so every screen agrees, and so does what an AI is told (ai_polls.rs).
 * Deleted people do not count.
 */
export function countVotes(
	poll: Poll,
	reactions: Reactions | undefined,
	here: (userId: string) => boolean = () => true
): VoteTally {
	const voters: string[][] = poll.answers.map(() => []);
	const lowest = new Map<string, number>();
	const votes = Object.entries(reactions ?? {}).flatMap(([emojiId, userIds]) => {
		const answer = voteIndex(emojiId);
		return answer === null || answer >= poll.answers.length ? [] : userIds.filter((raw) => here(identity(raw)) || here(raw)).map((raw) => ({ user: identity(raw), answer }));
	});
	for (const { user, answer } of votes) lowest.set(user, Math.min(answer, lowest.get(user) ?? answer));
	for (const { user, answer } of votes) {
		if (poll.one && answer !== lowest.get(user)) continue;
		if (!voters[answer].includes(user)) voters[answer].push(user);
	}
	const counts = voters.map((people) => people.length);
	const most = Math.max(0, ...counts);
	return { voters, counts, total: lowest.size, leaders: most ? counts.flatMap((count, i) => (count === most ? [i] : [])) : [] };
}

/** Leave somebody out only once the whole list of members is there. */
export const countVoter = (membersReady: boolean, known: boolean, self: boolean): boolean => !membersReady || known || self;

const isMe = (me: readonly string[]) => {
	const ids = me.map(identity);
	return (id: string) => ids.includes(identity(id));
};

/**
 * Every vote of this person on a message, by the number of its answer: also a second one in a poll with one
 * answer, and one behind the last answer. An older app may have written a sign another way, so it comes as it stands.
 */
export function signsOf(reactions: Reactions | undefined, me: readonly string[]): Map<number, string[]> {
	const mine = isMe(me);
	const found = new Map<number, string[]>();
	for (const [id, people] of Object.entries(reactions ?? {})) {
		const index = voteIndex(id);
		if (index !== null && people.some(mine)) found.set(index, [...(found.get(index) ?? []), id]);
	}
	return found;
}

/** What somebody wants of their votes and the server may not show yet: the number of an answer, and whether it is theirs. */
export type Wanted = ReadonlyMap<number, boolean>;

/** The votes of this person as they will be, in order. */
export function votesOf(signs: ReadonlyMap<number, unknown>, wanted?: Wanted): number[] {
	const all = new Set(signs.keys());
	for (const [index, yes] of wanted ?? []) if (yes) all.add(index); else all.delete(index);
	return [...all].sort((a, b) => a - b);
}

/** The ones of them that the card marks: in a poll with one answer the one that counts. */
export const picksOf = (poll: Poll, votes: readonly number[]): number[] =>
	votes.filter((index) => index < poll.answers.length).slice(0, poll.one ? 1 : undefined);

/** What a press on an answer makes of these votes. With one answer every other goes, also one that nobody sees. */
export function afterPress(poll: Poll, votes: readonly number[], index: number): number[] {
	const back = picksOf(poll, votes).includes(index);
	if (poll.one) return back ? [] : [index];
	return back ? votes.filter((one) => one !== index) : [...votes, index].sort((a, b) => a - b);
}

/** The votes on a message with those of this person as they will be. */
export function withVotes(reactions: Reactions | undefined, me: readonly string[], votes: readonly number[]): Reactions {
	const mine = isMe(me);
	const next: Reactions = {};
	for (const [id, people] of Object.entries(reactions ?? {})) {
		const index = voteIndex(id);
		next[id] = index === null || votes.includes(index) ? people : people.filter((one) => !mine(one));
	}
	const self = me.find((id) => id.startsWith('user-')) ?? me[0];
	if (self) for (const index of votes) if (!Object.entries(next).some(([id, people]) => voteIndex(id) === index && people.some(mine))) next[voteId(index)] = [...(next[voteId(index)] ?? []), self];
	return next;
}

