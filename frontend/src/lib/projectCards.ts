/**
 * Project cards outside the board: in the project's Discussion, and in Activity while it is open.
 * The server says only "the cards of this project changed" (roomChanges.ts); the cards are then read
 * through the ordinary, access-checked API. Nothing here writes, and nothing is stored: the board
 * keeps its own record of what somebody has seen (projectCardQueue.ts).
 */
import { readable, type Readable } from 'svelte/store';
import { fetchChannel } from './api/channelAccess';
import { getAuthToken, getStoredDbUserId, onAuthSessionCleared } from './authSession';
import { ROOM_CHANGED, watchRoom } from './roomChanges';
import { getServerUrl } from './serverUrl';
import { socket } from './socketConnectionState';
import type { TodoStatus } from './business/types';

export interface ProjectCard {
	taskId: string;
	channelId: string;
	title: string;
	status: TodoStatus | 'archived';
	assigneeUserId?: number | null;
	createdByUserId: number;
	createdAtMicros: number;
	updatedAtMicros: number;
	isArchived: boolean;
}
export type CardPerson = { id: number; name: string; isBot: boolean };

export interface ProjectCardsState {
	cards: ProjectCard[];
	people: CardPerson[];
	/** Cards that came in while this was on screen, for their landing. Emptied once they have landed. */
	landed: ReadonlySet<string>;
	/** Cards somebody started working on while this was on screen. Emptied the same way. */
	stamped: ReadonlySet<string>;
}
const NONE: ReadonlySet<string> = new Set();
export const NO_CARDS: ProjectCardsState = { cards: [], people: [], landed: NONE, stamped: NONE };
/** Longer than the last staggered landing in StreamCards.svelte. */
export const LANDING_MS = 1000;

export const cardTime = (card: ProjectCard) => card.createdAtMicros / 1000;

/** Who is on it: a card in progress with somebody's name on it, as on the board. */
export function workerOf(card: ProjectCard): number | null {
	return card.status === 'in_progress' && card.assigneeUserId ? card.assigneeUserId : null;
}

/** Cards put away (archived or set aside) are not part of the conversation. */
export function cardsToShow(cards: readonly ProjectCard[]): ProjectCard[] {
	return cards
		.filter((card) => !card.isArchived && card.status !== 'archived' && card.status !== 'scrapped')
		.sort((a, b) => a.createdAtMicros - b.createdAtMicros || a.taskId.localeCompare(b.taskId));
}

/** What changed between two reads. The first read is the starting point, so nothing in it is new. */
export function cardChanges(before: readonly ProjectCard[] | null, after: readonly ProjectCard[]) {
	const landed = new Set<string>();
	const stamped = new Set<string>();
	if (before) {
		const known = new Map(before.map((card) => [card.taskId, card]));
		for (const card of after) {
			const old = known.get(card.taskId);
			if (!old) landed.add(card.taskId);
			else if (workerOf(card) && workerOf(card) !== workerOf(old)) stamped.add(card.taskId);
		}
	}
	return { landed, stamped };
}

/**
 * Where each card goes in a conversation: before the first message written after it, or after the
 * last one. `slots[i]` are the cards before message `i`; the extra last slot is the end.
 * With `older`, earlier messages are not loaded, and neither are the cards from that time shown.
 */
export function placeCards(cards: readonly ProjectCard[], times: readonly number[], older = false): ProjectCard[][] {
	const slots: ProjectCard[][] = Array.from({ length: times.length + 1 }, () => []);
	let at = 0;
	for (const card of cards) {
		while (at < times.length && times[at] <= cardTime(card)) at++;
		if (at === 0 && older && times.length) continue;
		slots[at].push(card);
	}
	return slots;
}

/** Cards one person made in one go read as one entry. */
export const CARD_RUN_MS = 5 * 60_000;
export function cardRuns(cards: readonly ProjectCard[]): ProjectCard[][] {
	const runs: ProjectCard[][] = [];
	for (const card of cards) {
		const run = runs.at(-1);
		const last = run?.at(-1);
		if (run && last && last.createdByUserId === card.createdByUserId && cardTime(card) - cardTime(last) <= CARD_RUN_MS) run.push(card);
		else runs.push([card]);
	}
	return runs;
}

const tasksPath = (server: string, channelId: string) => `${server}/api/projects/${encodeURIComponent(channelId)}`;
const refusal = (status: number) => status === 401 || status === 403 || status === 404;

/** The cards of a project whose Discussion is on screen, kept up to date while anyone listens. */
export function followProjectCards(channelId: string): Readable<ProjectCardsState> {
	return readable<ProjectCardsState>(NO_CARDS, (set) => {
		let server = getServerUrl();
		let account = getStoredDbUserId(server);
		let raw: ProjectCard[] | null = null;
		let state = NO_CARDS;
		let stopped = false;
		let epoch = 0;
		let settling: ReturnType<typeof setTimeout> | undefined;

		const show = (next: Partial<ProjectCardsState>) => { state = { ...state, ...next }; set(state); };
		function forget() {
			epoch++;
			raw = null;
			clearTimeout(settling);
			show(NO_CARDS);
		}
		/** A sign-out, another account or another server: what was read belongs to nobody here. */
		function sameSession(): boolean {
			return server === getServerUrl() && account === getStoredDbUserId(server);
		}
		async function readPeople(mine: number) {
			try {
				const response = await fetchChannel(channelId, `${tasksPath(server, channelId)}/members`);
				if (!response.ok) return;
				const body = await response.json();
				if (!stopped && mine === epoch && sameSession() && Array.isArray(body.members)) show({ people: body.members });
			} catch { /* A name that is missing shows as a member number. */ }
		}
		async function look() {
			if (!sameSession()) {
				server = getServerUrl();
				account = getStoredDbUserId(server);
				forget();
			}
			if (account == null) return;
			const mine = epoch;
			const response = await fetchChannel(channelId, `${tasksPath(server, channelId)}/tasks`);
			if (stopped || mine !== epoch || !sameSession()) return;
			if (refusal(response.status)) return forget();
			if (!response.ok) return;
			const body = await response.json();
			if (stopped || mine !== epoch || !sameSession() || !Array.isArray(body.tasks)) return;
			const { landed, stamped } = cardChanges(raw, body.tasks);
			raw = body.tasks as ProjectCard[];
			// Two quick changes: the first one's landing is still running.
			const moving = { landed: new Set([...state.landed, ...landed]), stamped: new Set([...state.stamped, ...stamped]) };
			show({ cards: cardsToShow(raw), ...moving });
			if (landed.size || stamped.size) {
				clearTimeout(settling);
				settling = setTimeout(() => show({ landed: NONE, stamped: NONE }), LANDING_MS);
			}
			const known = new Set(state.people.map((person) => person.id));
			if (state.cards.some((card) => !known.has(card.createdByUserId) || (workerOf(card) && !known.has(workerOf(card)!)))) {
				void readPeople(mine);
			}
		}

		const watch = watchRoom({ kind: 'tasks', channelId: () => channelId, busy: () => false, look });
		const stopAuth = onAuthSessionCleared((origin) => { if (origin === server) forget(); });
		void look().catch(() => { /* The watcher looks again. */ });
		return () => {
			stopped = true;
			clearTimeout(settling);
			watch.stop();
			stopAuth();
		};
	});
}

/** Cards made this close to the newest change count as new when a project is heard from first. */
export const FIRST_LOOK_MS = 15_000;
const GATHER_MS = 250;

export interface CardArrival { card: ProjectCard; maker: CardPerson | null; worker: CardPerson | null }

/**
 * Cards being made in any project this account can open, from the moment somebody listens.
 * Only the server's announcement leads here, so a quiet project is never read. It reads with a plain
 * request: `fetchChannel` joins the room first, and watching must never join anybody to a project.
 */
export function followCardArrivals(): Readable<{ arrivals: CardArrival[]; landed: ReadonlySet<string> }> {
	return readable({ arrivals: [] as CardArrival[], landed: NONE }, (set) => {
		const server = getServerUrl();
		const account = getStoredDbUserId(server);
		const known = new Map<string, Set<string>>();
		const arrived = new Map<string, Set<string>>();
		const rows = new Map<string, CardArrival[]>();
		const people = new Map<string, CardPerson[]>();
		const gathering = new Map<string, ReturnType<typeof setTimeout>>();
		const running = new Set<string>();
		const again = new Set<string>();
		let landed: ReadonlySet<string> = NONE;
		let settling: ReturnType<typeof setTimeout> | undefined;
		let stopped = false;

		const sameSession = () => !stopped && server === getServerUrl() && account === getStoredDbUserId(server);
		const publish = () => set({
			arrivals: [...rows.values()].flat().sort((a, b) => b.card.createdAtMicros - a.card.createdAtMicros), landed
		});
		function forget(channelId: string) {
			known.delete(channelId); arrived.delete(channelId); people.delete(channelId);
			if (rows.delete(channelId)) publish();
		}
		const read = (path: string) => fetch(path, { headers: { Authorization: `Bearer ${getAuthToken() ?? ''}` } });

		async function look(channelId: string) {
			const response = await read(`${tasksPath(server, channelId)}/tasks`);
			if (!sameSession()) return;
			if (refusal(response.status)) return forget(channelId);
			if (!response.ok) return;
			const body = await response.json();
			if (!sameSession() || !Array.isArray(body.tasks)) return;
			const all = body.tasks as ProjectCard[];
			const before = known.get(channelId);
			// The first time there is nothing to compare with. The server's own times say which cards
			// belong to the change it just announced; this device's clock may be wrong.
			const newest = Math.max(...all.map((card) => card.updatedAtMicros), 0);
			const fresh = all.filter((card) => before
				? !before.has(card.taskId)
				: card.createdAtMicros >= newest - FIRST_LOOK_MS * 1000);
			known.set(channelId, new Set([...(before ?? []), ...all.map((card) => card.taskId)]));
			// Your own card is no news to you.
			const mine = arrived.get(channelId) ?? new Set<string>();
			const news = fresh.filter((card) => card.createdByUserId !== account);
			for (const card of news) mine.add(card.taskId);
			arrived.set(channelId, mine);
			if (!mine.size) return;
			const shown = cardsToShow(all).filter((card) => mine.has(card.taskId));
			const names = new Set((people.get(channelId) ?? []).map((person) => person.id));
			if (shown.some((card) => !names.has(card.createdByUserId) || (workerOf(card) && !names.has(workerOf(card)!)))) {
				try {
					const answer = await read(`${tasksPath(server, channelId)}/members`);
					const list = answer.ok ? (await answer.json()).members : null;
					if (Array.isArray(list)) people.set(channelId, list);
				} catch { /* The row then says "Someone". */ }
				if (!sameSession()) return;
			}
			const find = (id: number | null) => people.get(channelId)?.find((person) => person.id === id) ?? null;
			rows.set(channelId, shown.map((card) => ({ card, maker: find(card.createdByUserId), worker: find(workerOf(card)) })));
			if (news.length) {
				landed = new Set([...landed, ...news.map((card) => card.taskId)]);
				clearTimeout(settling);
				settling = setTimeout(() => { landed = NONE; publish(); }, LANDING_MS);
			}
			publish();
		}
		async function run(channelId: string) {
			if (running.has(channelId)) { again.add(channelId); return; }
			running.add(channelId);
			try { await look(channelId); } catch { /* The next announcement tries again. */ }
			running.delete(channelId);
			if (again.delete(channelId) && !stopped) request(channelId);
		}
		function request(channelId: string) {
			if (stopped || gathering.has(channelId)) return;
			gathering.set(channelId, setTimeout(() => { gathering.delete(channelId); void run(channelId); }, GATHER_MS));
		}
		const onChange = (payload?: unknown) => {
			const change = payload as { channelId?: unknown; kind?: unknown } | null | undefined;
			if (change?.kind === 'tasks' && typeof change.channelId === 'string' && change.channelId && sameSession()) request(change.channelId);
		};
		type Wire = { on: (event: string, fn: typeof onChange) => void; off: (event: string, fn: typeof onChange) => void };
		let bound: Wire | null = null;
		const stopSocket = socket.subscribe((next: Wire | null) => {
			if (next === bound) return;
			bound?.off(ROOM_CHANGED, onChange);
			bound = next ?? null;
			bound?.on(ROOM_CHANGED, onChange);
		});
		const stopAuth = onAuthSessionCleared((origin) => {
			if (origin === server) for (const channelId of [...known.keys()]) forget(channelId);
		});
		return () => {
			stopped = true;
			clearTimeout(settling);
			for (const timer of gathering.values()) clearTimeout(timer);
			stopSocket();
			stopAuth();
			bound?.off(ROOM_CHANGED, onChange);
		};
	});
}
