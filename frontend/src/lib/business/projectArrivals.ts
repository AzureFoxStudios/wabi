/**
 * What was sent from a project page and got no answer. The server may have it all the same, so before it
 * is sent again, or shown as not sent, somebody looks here whether it arrived. A lost answer on a weak
 * line then makes nothing twice, also after a reload.
 */
import { idOf, sameWords } from './projectRefusal';
import { cardChanged, cardHolds, cardNow } from './projectCardApi';
import { reviewHolds, reviewNow, roundArrived, verdictArrived, type Review, type ReviewWork, type VerdictKind } from './projectReviews';
import { answersHold, answersRun, ruleChanged, ruleHolds, ruleNow, type Rule, type RuleWords } from './projectRules';
import { decisionHolds, decisionNow, myId, type Decision, type NewDecision } from './projectWorkflow';
import { fetchWorkroom, offerHolds, offerNow, type Doing, type Handover, type Offer } from './projectWorkroom';
import type { cardFields, ProjectCard } from './sharedCards';

type CardFields = ReturnType<typeof cardFields>;
/**
 * `id` and `revision` say which thing was changed, and which one of it the change was made on.
 * `unsure`: other words went out under this number before, so something that is there can be made of those.
 */
export type Sent = { unsure?: boolean } & (
	| { what: 'card'; fields: CardFields }
	| { what: 'card-change'; id: string; revision: number; fields: CardFields }
	| { what: 'decision'; words: Omit<NewDecision, 'operationId'> }
	| { what: 'review'; work: ReviewWork }
	| { what: 'round'; id: string; revision: number; round: number; work: ReviewWork }
	| { what: 'verdict'; id: string; round: number; before: number; verdict: VerdictKind; note: string }
	| { what: 'rule'; words: RuleWords }
	| { what: 'rule-change'; id: string; revision: number; words: RuleWords }
	| { what: 'answers'; id: string; revision: number; answers: string[] }
	| { what: 'offer'; offer: Offer }
	| { what: 'state'; state: Doing; note: string; taskId?: string }
);

/** What is there under the number of something new, whatever it says by now. Throws when there is no answer. */
export async function thereAs(channelId: string, sent: Sent, operationId: string): Promise<unknown> {
	switch (sent.what) {
		case 'card': return await cardNow(channelId, idOf('task', operationId)) ?? null;
		case 'decision': return await decisionNow(channelId, operationId) ?? null;
		case 'review': return await reviewNow(channelId, idOf('review', operationId)) ?? null;
		case 'rule': return await ruleNow(channelId, idOf('rule', operationId)) ?? null;
		case 'offer': return await offerNow(channelId, idOf('handover', operationId)) ?? null;
		case 'answers': {
			const rule = await ruleNow(channelId, sent.id);
			return rule && answersRun(rule, operationId) ? rule : null;
		}
		default: return null;
	}
}
/** The thing these words went into, when they arrived. Null when they did not, and it throws when nobody knows. */
export async function whatArrived(channelId: string, sent: Sent, operationId: string): Promise<unknown> {
	const when = <T>(there: T | null | undefined, arrived: (there: T) => boolean): T | null => (there && arrived(there) ? there : null);
	switch (sent.what) {
		case 'card-change': return when(await cardNow(channelId, sent.id), (card) => cardChanged(card, sent.revision, sent.fields));
		case 'round': return when(await reviewNow(channelId, sent.id), (row) => roundArrived(row, sent, sent.work));
		case 'verdict': return when(await reviewNow(channelId, sent.id), (row) => verdictArrived(row, sent.before, sent.verdict, sent.note));
		case 'rule-change': return when(await ruleNow(channelId, sent.id), (rule) => ruleChanged(rule, sent.revision, sent.words));
		case 'state': return when((await fetchWorkroom(channelId)).people.find((one) => one.userId === myId() && !one.byAi), (me) => sameWords([me.state, me.note, me.taskId], [sent.state, sent.note, sent.taskId]));
	}
	const there = await thereAs(channelId, sent, operationId);
	if (!there) return null;
	if (sent.what === 'answers') return await theseArrived(channelId, there as Rule, operationId, sent) ? there : null;
	// Only these words went out from here under this number. Whatever somebody has made of it since, they arrived.
	// But nobody has touched revision 1: with other words in it, it is from another window.
	const itself = sent.what !== 'decision' || (there as Decision).decisionId === idOf('decision', operationId);
	if (!sent.unsure && !(itself && (there as Partial<Review>).revision === 1)) return there;
	switch (sent.what) {
		case 'card': return when(there as ProjectCard, (card) => cardHolds(card, sent.fields));
		case 'decision': return when(there as Decision, (row) => decisionHolds(row, sent.words));
		case 'review': return when(there as Review, (row) => reviewHolds(row, sent.work));
		case 'rule': return when(there as Rule, (rule) => ruleHolds(rule, sent.words));
		case 'offer': return when(there as Handover, (row) => offerHolds(row, sent.offer));
	}
}
/** The form tells only that some answers arrived. Which ones says the card they made, until somebody changes it or the form. */
async function theseArrived(channelId: string, rule: Rule, operationId: string, { answers, revision, unsure }: Extract<Sent, { what: 'answers' }>): Promise<boolean> {
	const id = answersRun(rule, operationId)?.taskId, card = id ? await cardNow(channelId, id) : undefined;
	return card?.revision === 1 && rule.revision === revision ? answersHold(rule, card, answers) : !unsure;
}
/** A change to something that is there. Sent again it would be there twice: the server knows it by no number. */
export const wouldDouble = (sent: Sent): boolean => sent.what === 'round' || sent.what === 'verdict' || sent.what === 'card-change' || sent.what === 'rule-change';
/** Both say the same, whichever version they were meant for. */
export function sameSent(one: Sent, other: Sent): boolean {
	const bare = (sent: Sent) => ({ ...sent, unsure: null, revision: null, round: null, before: null });
	return sameWords(bare(one), bare(other));
}
/** Nobody else was at it between the version that `sent` was made on and what it left there. */
export const onlyMine = (sent: Sent, there: unknown): boolean => sent.what !== 'round' || (there as Review).revision === sent.revision + 1;
/** The same words for a newer version of the thing. Null when they were meant for that one already. */
export function sentOnto(sent: Sent, there: unknown): Sent | null {
	const { revision = 0, round = 0, verdicts = [] } = (there ?? {}) as Partial<Review>;
	if (sent.what === 'verdict') {
		// Nobody judges what they have not seen: only their own words may have come in since, and no new round.
		const since = verdicts.slice(sent.before);
		return since.length && round === sent.round && since.every((one) => one.userId === myId() && !one.byAi) ? { ...sent, before: verdicts.length } : null;
	}
	if (!('revision' in sent) || revision <= sent.revision) return null;
	return sent.what === 'round' ? { ...sent, revision, round } : { ...sent, revision };
}
/** The thing a change was meant for, as it is now. */
export const thingNow = (channelId: string, sent: Sent): Promise<unknown> =>
	sent.what === 'round' ? reviewNow(channelId, sent.id) : sent.what === 'rule-change' ? ruleNow(channelId, sent.id) : Promise.resolve(null);
