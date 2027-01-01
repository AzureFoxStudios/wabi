/**
 * The workroom of a project: who says they are at work, who offers a card, and what nobody knows.
 * What somebody said stays apart from what is guessed; this file guesses nothing.
 */
import { fetchCards } from './projectCardApi';
import { idOf, sameWords, sendChange, sendNew, TakenBack } from './projectRefusal';
import { ask, myId, type CardLine, type HandoverState } from './projectWorkflow';

export const DOINGS = ['working', 'needs_person', 'waiting', 'free'] as const;
export type Doing = (typeof DOINGS)[number];
export interface CheckIn {
	userId: number; byAi: boolean; state: Doing; taskId: string | null; taskTitle: string | null; note: string; freeFor: number | null;
	sinceMicros: number; heardAtMicros: number; freshUntilMicros: number; fresh: boolean;
}
export interface Handover {
	handoverId: string; taskId: string; taskTitle: string | null; state: HandoverState; fromUserId: number; fromAi: boolean; toUserId: number | null;
	done: string; left: string; answeredByUserId: number | null; answer: string; createdAtMicros: number; updatedAtMicros: number; revision: number;
}
export interface Computer { workerId: string; name: string; model: string; botUserId: number; running: number; lastSeenMicros: number; connected: boolean }
export interface CodingSession { sessionId: string; title: string; status: string; model: string; link: string; waitingForPerson: boolean; projectTitle: string | null }
export interface Workroom {
	asOfMicros: number;
	people: CheckIn[];
	/** In progress on the board, and its holder has said nothing lately. */
	silent: CardLine[];
	offers: Handover[];
	answered: Handover[];
	computers: Computer[];
	/** Only ever the reader's own. */
	yourComputer?: { connected: boolean; lastSeenMillis: number; sessions: CodingSession[] };
}

export const fetchWorkroom = (channelId: string) => ask<Workroom>(channelId, 'workroom');
export const fetchOpenCards = async (channelId: string): Promise<CardLine[]> =>
	(await fetchCards(channelId)).filter((card) => !card.isArchived && !['done', 'scrapped', 'archived'].includes(card.status));
export const checkIn = (channelId: string, said: { state: Doing; taskId?: string; note: string }) => ask<CheckIn>(channelId, 'workroom/me', said);
export const checkOut = (channelId: string) => ask<unknown>(channelId, 'workroom/me', undefined, 'DELETE');
export const offerNow = async (channelId: string, id: string) => {
	const { offers, answered } = await fetchWorkroom(channelId);
	return [...offers, ...answered].find((one) => one.handoverId === id);
};
export interface Offer { taskId: string; toUserId?: number; done: string; left: string }
export const offerHolds = (row: Handover, offer: Offer): boolean =>
	sameWords([row.taskId, row.toUserId, row.done, row.left], [offer.taskId, offer.toUserId, offer.done, offer.left]);
export const offerCard = (channelId: string, { operationId, ...offer }: Offer & { operationId: string }, correct = true): Promise<Handover> => sendNew(
	correct,
	() => ask<Handover>(channelId, 'handovers', { operationId, ...offer }),
	() => offerNow(channelId, idOf('handover', operationId)),
	(there) => offerHolds(there, offer),
	// Nobody has answered it yet: it goes, and the newer words come in its place.
	async (there) => {
		if (there.state !== 'offered') return null;
		await answerOffer(channelId, there, 'take_back');
		throw new TakenBack();
	}
);
const ANSWERED = { accept: 'accepted', decline: 'declined', take_back: 'taken_back' } as const;
export const answerOffer = (channelId: string, row: Handover, answer: keyof typeof ANSWERED): Promise<Handover> => sendChange(
	() => ask<Handover>(channelId, `handovers/${encodeURIComponent(row.handoverId)}/answer`, { expectedRevision: row.revision, answer }),
	() => offerNow(channelId, row.handoverId),
	(now) => now.state === ANSWERED[answer] && (answer !== 'accept' || now.answeredByUserId === myId())
);

/** Whole minutes since then, never less than none: two clocks can disagree. */
export const minutesAgo = (micros: number, nowMicros: number): number => Math.max(0, Math.floor((nowMicros - micros) / 60_000_000));

/** Who still says so first, those who need a person before all others. */
export function inOrder(people: CheckIn[]): CheckIn[] {
	const rank = (row: CheckIn) => (row.fresh ? 0 : 10) + ['needs_person', 'working', 'waiting', 'free'].indexOf(row.state);
	return [...people].sort((a, b) => rank(a) - rank(b) || b.heardAtMicros - a.heardAtMicros);
}
