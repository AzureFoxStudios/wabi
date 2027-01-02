/**
 * Reads the cards of a project without downloading again what this page has already.
 *
 * A big project has hundreds of cards with long texts, megabytes in all, and every view that shows
 * them looks again after each change and once a minute. So the server is told the newest change that
 * is here, and sends only the cards that changed since. And as nearly all that text is in finished cards,
 * the list comes without theirs (`short`): the text of one comes when somebody opens it (`readCard`), and
 * that of all when somebody searches (`readTexts`). An older server sends all of it at once, as ever.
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
	/** It came without its long texts. */
	short?: unknown;
}
export interface CardsRead<Card> {
	response: Response;
	/** All cards of the project, or `null` when the server refused or sent something else. The same
	 * list as before when nothing changed. The next read builds on it: never change it or a card in it. */
	cards: Card[] | null;
}

/** The last projects stay here after their page was left, so coming back to one costs next to nothing:
 * four, or as many as have so many cards together. */
const FEWEST = 4;
const MOST_CARDS = 3000;
const here = new Map<string, CardRow[]>();
const keyOf = (server: string, account: number | null | undefined, channelId: string) => JSON.stringify([server, account ?? null, channelId]);
/** Goes up with every sign-out, so that what is still on its way then is not kept. */
let visit = 0;
onAuthSessionCleared(() => { visit++; here.clear(); });

/** The next read takes nothing for granted: somebody pressed Refresh, or the server refused a card as out of date. */
export function forgetCards(server: string, account: number | null | undefined, channelId: string): void {
	here.delete(keyOf(server, account, channelId));
}

/** `get` asks for the list with this at the end of its address. */
export async function readCards<Card extends CardRow>(
	server: string, account: number | null | undefined, channelId: string, get: (query: string) => Promise<Response>
): Promise<CardsRead<Card>> {
	const key = keyOf(server, account, channelId), during = visit;
	const known = here.get(key) as Card[] | undefined;
	if (known?.length) {
		const newest = known.reduce((latest, card) => Math.max(latest, card.updatedAtMicros), 0);
		const read = await answer<Card>(await get(`?changedSince=${newest}`));
		if (!read.cards || !read.onlyChanged) return keep(key, during, read);
		const cards = withChanges(known, read.cards);
		// Sums over all cards of the project, as the server has them. Others here mean that a change
		// was missed (a clock that was set back, a backup): then all of them are read once more.
		if (sum(cards, (card) => card.revision) === read.revisions && sum(cards, (card) => card.updatedAtMicros % 1e9) === read.times)
			return keep(key, during, { response: read.response, cards });
	}
	return keep(key, during, await answer<Card>(await get('?texts=open')));
}

/** One card with its texts. `get` asks for that card. */
export async function readCard<Card extends CardRow>(
	server: string, account: number | null | undefined, channelId: string, card: CardRow, get: () => Promise<Card>
): Promise<Card> {
	const key = keyOf(server, account, channelId), during = visit;
	const there = here.get(key)?.find((one) => one.taskId === card.taskId && one.revision >= card.revision && !one.short) as Card | undefined;
	if (there) return there;
	const whole = await get();
	if (during === visit) addTexts(key, [whole]);
	return whole;
}
/** The whole cards of a project, with all their texts. `get` asks for the list as it is. */
export async function readTexts<Card extends CardRow>(
	server: string, account: number | null | undefined, channelId: string, get: () => Promise<Response>
): Promise<Card[] | null> {
	const during = visit, { cards } = await answer<Card>(await get());
	if (cards && during === visit) addTexts(keyOf(server, account, channelId), cards);
	return cards;
}
/** `cards`, with the texts of those that came without, where `whole` has the same version of them. */
export function withTexts<Card extends CardRow>(cards: Card[], whole: readonly Card[]): Card[] {
	if (!cards.some((card) => card.short)) return cards;
	const all = new Map(whole.map((card) => [card.taskId, card]));
	const found = (card: Card) => { const one = card.short && all.get(card.taskId); return one && !one.short && one.revision === card.revision ? one : null; };
	// What a card waits for follows the other cards of the list it stands in.
	return cards.some(found) ? cards.map((card) => { const one = found(card); return one ? { ...one, stillWaitingOn: card.stillWaitingOn, waitedForBy: card.waitedForBy } : card; }) : cards;
}
function addTexts(key: string, whole: CardRow[]): void {
	const cards = here.get(key);
	if (cards) here.set(key, withTexts(cards, whole));
}

const sum = (cards: CardRow[], of: (card: CardRow) => number) => cards.reduce((all, card) => all + of(card), 0);

async function answer<Card>(response: Response): Promise<CardsRead<Card> & { onlyChanged?: boolean; revisions?: number; times?: number }> {
	if (!response.ok) return { response, cards: null };
	const body = await response.json();
	return { response, cards: Array.isArray(body?.tasks) ? body.tasks : null, onlyChanged: body?.onlyChanged === true, revisions: body?.revisions, times: body?.times };
}

function keep<Card extends CardRow>(key: string, during: number, { response, cards }: CardsRead<Card>): CardsRead<Card> {
	if (cards && during === visit) {
		// Texts that came meanwhile, or before the whole list was read once more, stay.
		cards = withTexts(cards, (here.get(key) ?? []) as Card[]);
		here.delete(key); here.set(key, cards);
	}
	// Refused: they are not this account's to see any more. "Too busy" says nothing about the cards.
	if ([401, 403, 404].includes(response.status)) here.delete(key);
	let all = 0;
	for (const list of here.values()) all += list.length;
	for (const [oldest, list] of here) {
		if (here.size <= FEWEST || all <= MOST_CARDS) break;
		here.delete(oldest);
		all -= list.length;
	}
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
