/** Reading and changing a project's shared cards outside the board. The server checks every right. */
import { fetchChannel } from '$lib/api/channelAccess';
import { getAuthToken, getStoredDbUserId } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { forgetCards, readCards } from './cardReads';
import { idOf, sameWords, sendChange, sendNew } from './projectRefusal';
import { ask, myId, WorkflowError } from './projectWorkflow';
import type { cardFields, ProjectCard } from './sharedCards';

type CardFields = ReturnType<typeof cardFields>;

/** `anew`: the server refused a card as out of date, so nothing this page has already counts. */
export const fetchCards = async (channelId: string, anew = false): Promise<ProjectCard[]> => {
	const server = getServerUrl(), account = getStoredDbUserId(server);
	if (anew) forgetCards(server, account, channelId);
	const { response, cards } = await readCards<ProjectCard>(server, account, channelId, (query) =>
		fetchChannel(channelId, `${server}/api/projects/${encodeURIComponent(channelId)}/tasks${query}`, { headers: { Authorization: `Bearer ${getAuthToken() ?? ''}` } }));
	if (!response.ok) throw new WorkflowError(response.status);
	if (!cards) throw new Error('No cards in the answer');
	return cards;
};
const sendCard = (card: ProjectCard, change: Partial<CardFields>) => ask<ProjectCard>(card.channelId, `tasks/${encodeURIComponent(card.taskId)}`, {
	expectedRevision: card.revision,
	title: card.title,
	description: card.description,
	status: card.status,
	priority: card.priority,
	dueDateMillis: card.dueDateMillis,
	assigneeUserId: card.assigneeUserId,
	...change
}, 'PUT');
export const cardNow = async (channelId: string, taskId: string, anew = false) => (await fetchCards(channelId, anew)).find((one) => one.taskId === taskId);
export const cardHolds = (card: ProjectCard, fields: Partial<CardFields>) =>
	(Object.keys(fields) as (keyof CardFields)[]).every((key) => sameWords(card[key as keyof ProjectCard], fields[key]));

export const createCard = (channelId: string, operationId: string, fields: CardFields, correct = true): Promise<ProjectCard> => sendNew(
	correct,
	() => ask<ProjectCard>(channelId, 'tasks', { operationId, ...fields }),
	() => cardNow(channelId, idOf('task', operationId), true),
	(there) => cardHolds(there, fields),
	// Nobody has touched it since: it takes the newer words.
	async (there) => (there.revision === 1 ? sendCard(there, fields) : null)
);
export const cardChanged = (now: ProjectCard, revision: number, change: Partial<CardFields>): boolean =>
	now.updatedByUserId === myId() && now.revision === revision + 1 && cardHolds(now, change);
/** `change` over the card as it was read. What is left out here (notes, checklist, links…) the server keeps. */
export const changeCard = (card: ProjectCard, change: Partial<CardFields>): Promise<ProjectCard> => sendChange(
	() => sendCard(card, change),
	() => cardNow(card.channelId, card.taskId, true),
	(now) => cardChanged(now, card.revision, change)
);
