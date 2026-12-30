/**
 * Reads the cards of a project without downloading again what this page has already.
 *
 * A big project has hundreds of cards with long texts, megabytes in all, and every view that shows
 * them looks again after each change and once a minute. So the server is told the newest change that
 * is here, and sends only the cards that changed since.
 */
import { onAuthSessionCleared } from '../authSession';

/** What this needs to know of a card. Each view has a type of its own for the rest. */
export interface CardRow {
	taskId: string;
	status: string;
	isArchived: boolean;
	createdAtMicros: number;
	updatedAtMicros: number;
	revision: number;
	waitsOnTaskIds?: string[];
	stillWaitingOn?: string[];
	waitedForBy?: string[];
}
export interface CardsRead<Card> {
	response: Response;
	/** All cards of the project, or `null` when the server refused or sent something else. The same
	 * list as before when nothing changed. The next read builds on it: never change it or a card in it. */
	cards: Card[] | null;
}

/** So many projects stay here after their page was left; coming back to one costs next to nothing. */
const MOST = 4;
const here = new Map<string, CardRow[]>();
onAuthSessionCleared(() => here.clear());

/** `get` asks for the list with this at the end of its address. */
export async function readCards<Card extends CardRow>(
	server: string, account: number | null | undefined, channelId: string, get: (query: string) => Promise<Response>
): Promise<CardsRead<Card>> {
	const key = JSON.stringify([server, account ?? null, channelId]);
	const known = here.get(key) as Card[] | undefined;
	if (known?.length) {
		const newest = known.reduce((latest, card) => Math.max(latest, card.updatedAtMicros), 0);
		const read = await answer<Card>(await get(`?changedSince=${newest}`));
		if (!read.cards || !read.onlyChanged) return keep(key, read);
		const cards = withChanges(known, read.cards);
		// The sum over all cards of the project, as the server has it. Another one here means that a
		// change was missed (a clock that was set back, a backup): then all of them are read once more.
		if (cards.reduce((sum, card) => sum + card.revision, 0) === read.revisions) return keep(key, { response: read.response, cards });
	}
	return keep(key, await answer<Card>(await get('')));
}

async function answer<Card>(response: Response): Promise<CardsRead<Card> & { onlyChanged?: boolean; revisions?: number }> {
	if (!response.ok) return { response, cards: null };
	const body = await response.json();
	return { response, cards: Array.isArray(body?.tasks) ? body.tasks : null, onlyChanged: body?.onlyChanged === true, revisions: body?.revisions };
}

function keep<Card extends CardRow>(key: string, { response, cards }: CardsRead<Card>): CardsRead<Card> {
	here.delete(key);
	if (cards) here.set(key, cards);
	for (const oldest of here.keys()) if (here.size > MOST) here.delete(oldest); else break;
	return { response, cards };
}

/** The cards with those that changed in their places, in the server's order. */
function withChanges<Card extends CardRow>(known: Card[], changed: Card[]): Card[] {
	if (!changed.length) return known;
	const cards = new Map(known.map((card) => [card.taskId, card]));
	for (const card of changed) cards.set(card.taskId, card);
	return withLinks([...cards.values()].sort((a, b) => a.createdAtMicros - b.createdAtMicros || (a.taskId < b.taskId ? -1 : 1)));
}

const isOpen = (card: CardRow) => !card.isArchived && !['done', 'scrapped', 'archived'].includes(card.status);
const same = (a: string[] = [], b: string[] = []) => a.length === b.length && a.every((id, at) => id === b[at]);

/** What a card waits for and what waits for it changes with other cards. The server's rule (`Links` in project_briefing.rs). */
function withLinks<Card extends CardRow>(cards: Card[]): Card[] {
	const open = cards.filter(isOpen);
	const isThere = new Set(open.map((card) => card.taskId));
	const waiting = new Map<string, string[]>();
	for (const card of open) for (const id of card.waitsOnTaskIds ?? []) waiting.set(id, [...(waiting.get(id) ?? []), card.taskId]);
	return cards.map((card) => {
		const stillWaitingOn = (card.waitsOnTaskIds ?? []).filter((id) => isThere.has(id));
		const waitedForBy = waiting.get(card.taskId) ?? [];
		return same(card.stillWaitingOn, stillWaitingOn) && same(card.waitedForBy, waitedForBy) ? card : { ...card, stillWaitingOn, waitedForBy };
	});
}
