/** Reading and changing a project's shared cards outside the board. The server checks every right. */
import { fetchChannel } from '$lib/api/channelAccess';
import { getAuthToken, getStoredDbUserId } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { forgetCards, readCards } from './cardReads';
import { ask, WorkflowError } from './projectWorkflow';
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
export const createCard = (channelId: string, operationId: string, fields: CardFields) => ask<ProjectCard>(channelId, 'tasks', { operationId, ...fields });
/** `change` over the card as it was read. What is left out here (notes, checklist, links…) the server keeps. */
export const changeCard = (card: ProjectCard, change: Partial<CardFields>) => ask<ProjectCard>(card.channelId, `tasks/${encodeURIComponent(card.taskId)}`, {
	expectedRevision: card.revision,
	title: card.title,
	description: card.description,
	status: card.status,
	priority: card.priority,
	dueDateMillis: card.dueDateMillis,
	assigneeUserId: card.assigneeUserId,
	...change
}, 'PUT');
