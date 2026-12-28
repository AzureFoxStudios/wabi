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

/** What just happened to the cards of a row. */
export interface CardsLive {
	/** Cards that came in while this was on screen, and their turn among those that came together. */
	landed: Landings;
	/** Cards somebody started working on while this was on screen. */
	stamped: Landings;
	/** The card that came in or was claimed last while this was on screen. */
	latest: string | null;
}
export interface ProjectCardsState extends CardsLive {
	cards: ProjectCard[];
	people: CardPerson[];
	/** How many cards came in last, for the announcement; 0 once they have landed. */
	news: number;
}
export type Landings = ReadonlyMap<string, number>;
const NONE: Landings = new Map();
export const NO_CARDS: ProjectCardsState = { cards: [], people: [], landed: NONE, stamped: NONE, latest: null, news: 0 };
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
 * Where each thing goes in a conversation: before the first message written after it, or after the
 * last one. `slots[i]` stand before message `i`; the extra last slot is the end.
 * With `older`, earlier messages are not loaded, and neither are the things from that time shown;
 * `newer` says the same of the end, where they would otherwise pile up out of their time.
 */
export function placeInTime<T>(things: readonly T[], timeOf: (thing: T) => number, times: readonly number[], older = false, newer = false): T[][] {
	const slots: T[][] = Array.from({ length: times.length + 1 }, () => []);
	let at = 0;
	for (const thing of things) {
		while (at < times.length && times[at] <= timeOf(thing)) at++;
		if (times.length && ((at === 0 && older) || (at === times.length && newer))) continue;
		slots[at].push(thing);
	}
	return slots;
}

/** The card that lies open: the one something happened to last, or else the newest. */
export function frontCard(cards: readonly ProjectCard[], latest: string | null): ProjectCard {
	return cards.find((card) => card.taskId === latest) ?? cards[cards.length - 1];
}

/** Entrances that are due. Each batch ends on its own time, so a steady stream does not keep old ones due. */
function dueLandings(changed: () => void) {
	let due: Landings = NONE;
	const timers = new Set<ReturnType<typeof setTimeout>>();
	return {
		get due() { return due; },
		add(ids: Iterable<string>) {
			const batch = [...ids];
			if (!batch.length) return;
			due = new Map([...due, ...batch.map((id, turn) => [id, turn] as const)]);
			const timer = setTimeout(() => {
				timers.delete(timer);
				due = new Map([...due].filter(([id]) => !batch.includes(id)));
				changed();
			}, LANDING_MS);
			timers.add(timer);
		},
		clear() {
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
			due = NONE;
		}
	};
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
		const landings = dueLandings(() => show({ landed: landings.due, ...(landings.due.size ? {} : { news: 0 }) }));
		const stamps = dueLandings(() => show({ stamped: stamps.due }));

		const show = (next: Partial<ProjectCardsState>) => { state = { ...state, ...next }; set(state); };
		function forget() {
			epoch++;
			raw = null;
			landings.clear();
			stamps.clear();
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
			const cards = cardsToShow(raw);
			const fresh = cards.filter((card) => landed.has(card.taskId)).map((card) => card.taskId);
			landings.add(fresh);
			stamps.add(stamped);
			show({ cards, landed: landings.due, stamped: stamps.due, latest: fresh.at(-1) ?? [...stamped].at(-1) ?? state.latest, ...(fresh.length ? { news: fresh.length } : {}) });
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
			landings.clear();
			stamps.clear();
			watch.stop();
			stopAuth();
		};
	});
}

/** Cards made this close to the newest change count as new when a project is heard from first. */
export const FIRST_LOOK_MS = 15_000;
const GATHER_MS = 250;

/** One project's new cards, oldest first, and the people named on them. */
export interface ProjectArrivals extends CardsLive { channelId: string; cards: ProjectCard[]; people: CardPerson[] }

/**
 * Cards being made in any project this account can open, from the moment somebody listens.
 * Only the server's announcement leads here, so a quiet project is never read. It reads with a plain
 * request: `fetchChannel` joins the room first, and watching must never join anybody to a project.
 */
export function followCardArrivals(): Readable<ProjectArrivals[]> {
	return readable<ProjectArrivals[]>([], (set) => {
		let server = getServerUrl();
		let account = getStoredDbUserId(server);
		/** Every card as last read, by project. */
		const known = new Map<string, Map<string, ProjectCard>>();
		const arrived = new Map<string, Set<string>>();
		const rows = new Map<string, { cards: ProjectCard[]; latest: string | null }>();
		const people = new Map<string, CardPerson[]>();
		const gathering = new Map<string, ReturnType<typeof setTimeout>>();
		const running = new Set<string>();
		const again = new Set<string>();
		const landings = dueLandings(() => publish());
		const stamps = dueLandings(() => publish());
		let stopped = false;

		const sameSession = () => !stopped && server === getServerUrl() && account === getStoredDbUserId(server);
		const publish = () => set([...rows].map(([channelId, row]) => ({
			channelId, ...row, people: people.get(channelId) ?? [], landed: landings.due, stamped: stamps.due
		})));
		function forget(channelId: string) {
			known.delete(channelId); arrived.delete(channelId); people.delete(channelId);
			if (rows.delete(channelId)) publish();
		}
		/** Another account or server since the last look: nothing read so far belongs to it. */
		function settleSession() {
			if (sameSession()) return;
			server = getServerUrl();
			account = getStoredDbUserId(server);
			landings.clear();
			stamps.clear();
			for (const channelId of [...known.keys()]) forget(channelId);
		}
		/** Always the key of the server that is asked, never of the one that is current. */
		const read = (origin: string, channelId: string, what: 'tasks' | 'members') => fetch(`${tasksPath(origin, channelId)}/${what}`, { headers: { Authorization: `Bearer ${getAuthToken(origin) ?? ''}` } });

		async function look(channelId: string) {
			if (!sameSession() || account == null) return;
			const origin = server;
			const current = () => origin === server && sameSession();
			const response = await read(origin, channelId, 'tasks');
			if (!current()) return;
			if (refusal(response.status)) return forget(channelId);
			if (!response.ok) return;
			const body = await response.json();
			if (!current() || !Array.isArray(body.tasks)) return;
			const all = body.tasks as ProjectCard[];
			const before = known.get(channelId);
			// The first time there is nothing to compare with. The server's own times say which cards
			// belong to the change it just announced; this device's clock may be wrong.
			const newest = Math.max(...all.map((card) => card.updatedAtMicros), 0);
			const fresh = all.filter((card) => before
				? !before.has(card.taskId)
				: card.createdAtMicros >= newest - FIRST_LOOK_MS * 1000);
			const { stamped } = cardChanges(before ? [...before.values()] : null, all);
			known.set(channelId, new Map([...(before ?? []), ...all.map((card) => [card.taskId, card] as const)]));
			// Your own card is no news to you.
			const mine = arrived.get(channelId) ?? new Set<string>();
			const news = fresh.filter((card) => card.createdByUserId !== account);
			for (const card of news) mine.add(card.taskId);
			arrived.set(channelId, mine);
			if (!mine.size) return;
			const shown = cardsToShow(all).filter((card) => mine.has(card.taskId));
			if (!shown.length) {
				if (rows.delete(channelId)) publish();
				return;
			}
			const names = new Set((people.get(channelId) ?? []).map((person) => person.id));
			if (shown.some((card) => !names.has(card.createdByUserId) || (workerOf(card) && !names.has(workerOf(card)!)))) {
				try {
					const answer = await read(origin, channelId, 'members');
					const list = answer.ok ? (await answer.json()).members : null;
					if (Array.isArray(list)) people.set(channelId, list);
				} catch { /* The row then shows a member number. */ }
				if (!current()) return;
			}
			const ids = new Set(shown.map((card) => card.taskId));
			const landed = cardsToShow(news).map((card) => card.taskId);
			const claimed = [...stamped].filter((id) => ids.has(id));
			landings.add(landed);
			stamps.add(claimed);
			rows.set(channelId, { cards: shown, latest: landed.at(-1) ?? claimed.at(-1) ?? rows.get(channelId)?.latest ?? null });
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
			if (change?.kind === 'tasks' && typeof change.channelId === 'string' && change.channelId) {
				settleSession();
				request(change.channelId);
			}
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
			landings.clear();
			stamps.clear();
			for (const timer of gathering.values()) clearTimeout(timer);
			stopSocket();
			stopAuth();
			bound?.off(ROOM_CHANGED, onChange);
		};
	});
}

/** A feed that goes on for a moment after its last listener left. */
export function lingering<T>(feed: Readable<T>, ms: number): Readable<T> {
	return {
		subscribe(run, invalidate) {
			const stop = feed.subscribe(run, invalidate);
			return () => {
				const linger = feed.subscribe(() => {});
				stop();
				setTimeout(linger, ms);
			};
		}
	};
}

/**
 * What Activity shows: one feed for the stage, the dock and a floating panel. Moving from one to the
 * other closes the old one first, and what it collected must not be lost with it.
 */
export const cardArrivals = lingering(followCardArrivals(), 2000);
