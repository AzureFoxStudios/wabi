import type { Poll } from './block';
import { voteIndex, VOTE_IDS } from './block';

export { voteIndex, isPollVote, VOTE_IDS } from './block';

export const voteId = (index: number): string => VOTE_IDS[index] ?? '';

export interface VoteTally {
	voters: string[][];
	counts: number[];
	total: number;
	leaders: number[];
}

const identity = (id: string) => (/^\d+$/.test(id) ? `user-${id}` : id);

/**
 * Count the votes on a poll. In a one-answer poll a person with two votes keeps
 * the lowest answer, so every screen agrees. Deleted people do not count.
 */
export function countVotes(
	poll: Poll,
	reactions: Record<string, string[]> | undefined,
	here: (userId: string) => boolean = () => true
): VoteTally {
	const voters: string[][] = poll.answers.map(() => []);
	const seen = new Map<string, number>();
	const order: { user: string; answer: number }[] = [];
	for (const [emojiId, userIds] of Object.entries(reactions ?? {})) {
		const answer = voteIndex(emojiId);
		if (answer === null || answer >= poll.answers.length) continue;
		for (const raw of userIds) {
			const user = identity(raw);
			if (!here(user) && !here(raw)) continue;
			order.push({ user, answer });
		}
	}
	for (const { user, answer } of order) {
		if (poll.one) {
			const had = seen.get(user);
			if (had !== undefined) {
				if (answer < had) {
					voters[had] = voters[had].filter((id) => id !== user);
					seen.set(user, answer);
					if (!voters[answer].includes(user)) voters[answer].push(user);
				}
				continue;
			}
			seen.set(user, answer);
		} else if (voters[answer].includes(user)) continue;
		voters[answer].push(user);
	}
	const counts = voters.map((people) => people.length);
	const total = poll.one ? seen.size : new Set(voters.flat()).size;
	const most = Math.max(0, ...counts);
	const leaders = most ? counts.flatMap((count, i) => (count === most ? [i] : [])) : [];
	return { voters, counts, total, leaders };
}

export function myVotes(tally: VoteTally, me: string | readonly string[] | null | undefined): number[] {
	const ids = (Array.isArray(me) ? me : me ? [me] : []).flatMap((one) => [one, identity(one)]);
	if (!ids.length) return [];
	return tally.voters.flatMap((people, i) => (people.some((id) => ids.includes(id) || ids.includes(identity(id))) ? [i] : []));
}

/** Leave somebody out only once the whole list of members is there. */
export const countVoter = (membersReady: boolean, known: boolean, self: boolean): boolean => !membersReady || known || self;

/** What to send, then what to take back, so a dropped line never leaves the vote gone. */
export function voteChange(poll: Poll, mine: readonly number[], index: number): { add: string | null; remove: string[] } {
	if (mine.includes(index)) return { add: null, remove: [voteId(index)] };
	return { add: voteId(index), remove: poll.one ? mine.map(voteId) : [] };
}
