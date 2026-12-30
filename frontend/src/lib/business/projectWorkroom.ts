/**
 * The workroom of a project: who says they are at work, who offers a card, and what nobody knows.
 * What somebody said stays apart from what is guessed; this file guesses nothing.
 */
import { fetchCards } from './projectCardApi';
import { ask, type CardLine, type HandoverState } from './projectWorkflow';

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
export const offerCard = (channelId: string, offer: { operationId: string; taskId: string; toUserId?: number; done: string; left: string }) => ask<Handover>(channelId, 'handovers', offer);
export const answerOffer = (channelId: string, row: Handover, answer: 'accept' | 'decline' | 'take_back') =>
	ask<Handover>(channelId, `handovers/${encodeURIComponent(row.handoverId)}/answer`, { expectedRevision: row.revision, answer });

/** Whole minutes since then, never less than none: two clocks can disagree. */
export const minutesAgo = (micros: number, nowMicros: number): number => Math.max(0, Math.floor((nowMicros - micros) / 60_000_000));

/** Who still says so first, those who need a person before all others. */
export function inOrder(people: CheckIn[]): CheckIn[] {
	const rank = (row: CheckIn) => (row.fresh ? 0 : 10) + ['needs_person', 'working', 'waiting', 'free'].indexOf(row.state);
	return [...people].sort((a, b) => rank(a) - rank(b) || b.heardAtMicros - a.heardAtMicros);
}
