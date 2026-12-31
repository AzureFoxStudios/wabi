/**
 * Every meeting that lies ahead in the rooms this account can open, kept on the device. It is read
 * once when Wabi connects; after that only a room where something changed is read again, so opening
 * a room asks for nothing, and without a signal everything is still there.
 *
 * Coming or not is written down here first and sent when there is a connection. The last press counts.
 */
import { get, readable, type Readable } from 'svelte/store';
import { fetchWithTimeout } from '$lib/api/utils';
import { getAuthToken, getStoredDbUserId, onAuthSessionCleared } from '$lib/authSession';
import { ROOM_CHANGED } from '$lib/roomChanges';
import { getServerUrl } from '$lib/serverUrl';
import { connected, socket } from '$lib/socketConnectionState';
import { DAY, endOf, newsFor, newsKey, withPressed, type Coming, type Meeting, type MeetingNews, type Pressed } from './meeting';

export interface Book {
	/** Null while it is not known. False with a server that has no meetings. */
	available: boolean | null;
	me: number | null;
	meetings: Meeting[];
	/** Over for more than a day, by room, once somebody read back that far. */
	past: Record<string, Meeting[]>;
	pressed: Record<string, Pressed>;
	news: MeetingNews[];
}
const EMPTY: Book = { available: null, me: null, meetings: [], past: {}, pressed: {}, news: [] };

/** Everybody hears of a change in the same moment; asked for in the same moment it would be a rush. */
const GATHER_MS = 250;
const SPREAD_MS = 1000;
const LOOK_AGAIN_MS = 10 * 60_000;
const TRY_AGAIN_MS = 20_000;
/** So many pieces of news are remembered as told. */
const MOST_TOLD = 200;

export class MeetingError extends Error {
	constructor(readonly status: number, message: string) { super(message); }
}
/** Trying again later would not change the answer. */
const final = (status: number) => status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;

async function ask<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
	const server = getServerUrl();
	const headers: Record<string, string> = { Authorization: `Bearer ${getAuthToken(server) ?? ''}` };
	if (body !== undefined) headers['Content-Type'] = 'application/json';
	const response = await fetchWithTimeout(`${server}/api/meetings${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
	const answer = await response.json().catch(() => null);
	if (!response.ok) throw new MeetingError(response.status, String(answer?.error ?? ''));
	return answer as T;
}
const at = (...parts: string[]) => parts.map((part) => `/${encodeURIComponent(part)}`).join('');

interface Kept { meetings: Meeting[]; pressed: Record<string, Pressed>; told: string[] }
const keptUnder = (server: string, account: number) => `wabi:meetings:${server}|${account}`;
function readKept(key: string): Kept {
	try {
		const kept = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<Kept> | null;
		return { meetings: Array.isArray(kept?.meetings) ? kept.meetings : [], pressed: kept?.pressed ?? {}, told: Array.isArray(kept?.told) ? kept.told : [] };
	} catch {
		return { meetings: [], pressed: {}, told: [] };
	}
}

let book = EMPTY;
let key: string | null = null;
let publish: (next: Book) => void = () => {};
/** Goes up when another account or server takes over: an answer from before belongs to nobody here. */
let epoch = 0;

function show(next: Partial<Book>): void {
	book = { ...book, ...next };
	publish(book);
}
function keep(change: Partial<Kept> = {}): void {
	if (!key) return;
	try {
		// Another tab may have told something or taken an answer meanwhile.
		localStorage.setItem(key, JSON.stringify({ meetings: book.meetings, pressed: book.pressed, told: readKept(key).told, ...change }));
	} catch { /* A full or closed storage: it lasts as long as the page. */ }
}

/** Whose meetings these are now. */
function settle(): boolean {
	const server = getServerUrl();
	const account = getStoredDbUserId(server);
	const now = account === null ? null : keptUnder(server, account);
	if (now !== key) {
		epoch++;
		key = now;
		const kept = now ? readKept(now) : null;
		show({ ...EMPTY, me: account, meetings: kept?.meetings ?? [], pressed: kept?.pressed ?? {} });
	}
	return key !== null;
}

/** With a `room`, only what is said about that one is new; the others stay. */
function take(rows: Meeting[], room: string | null, now: number): void {
	const before = book.meetings;
	const meetings = [...(room ? before.filter((meeting) => meeting.channelId !== room) : []), ...rows].sort((a, b) => a.startsAtMillis - b.startsAtMillis);
	const told = new Set(key ? readKept(key).told : []);
	const news = book.me === null ? [] : newsFor(before.map(mine), rows.map(mine), book.me, now).filter((one) => !told.has(newsKey(one)));
	show({ available: true, meetings, news: [...book.news, ...news] });
	keep();
}
const mine = (meeting: Meeting) => withPressed(meeting, book.pressed[meeting.meetingId], book.me);

async function lookEverywhere(): Promise<void> {
	if (!settle()) return;
	const started = epoch;
	try {
		const { meetings, nowMillis } = await ask<{ meetings: Meeting[]; nowMillis: number }>('');
		if (started === epoch) take(meetings, null, nowMillis);
	} catch (error) {
		// An older server has no meetings; nothing of them is shown then.
		if (started === epoch && error instanceof MeetingError && error.status === 404) show({ available: false });
	}
}
async function lookInto(room: string): Promise<void> {
	if (!settle()) return;
	const started = epoch;
	try {
		const { meetings, nowMillis } = await ask<{ meetings: Meeting[]; nowMillis: number }>(at(room));
		if (started === epoch) take(meetings, room, nowMillis);
	} catch (error) {
		// Closed to this account since, or gone.
		if (started === epoch && error instanceof MeetingError && (error.status === 403 || error.status === 404)) take([], room, Date.now());
	}
}

/** Reads what is over in a room, once, when somebody has read back that far. */
const pastRead = new Set<string>();
export async function lookBack(room: string): Promise<void> {
	if (!settle() || !book.available || pastRead.has(`${epoch}|${room}`)) return;
	const started = epoch;
	pastRead.add(`${started}|${room}`);
	try {
		const { meetings, nowMillis } = await ask<{ meetings: Meeting[]; nowMillis: number }>(`${at(room)}?past=true`);
		if (started !== epoch) return;
		show({ past: { ...book.past, [room]: meetings.filter((meeting) => endOf(meeting) + DAY <= nowMillis) } });
	} catch {
		pastRead.delete(`${started}|${room}`);
	}
}

/** The answer to something done here is newer than what was read before. */
function put(meeting: Meeting): void {
	show({ meetings: [...book.meetings.filter((old) => old.meetingId !== meeting.meetingId), meeting].sort((a, b) => a.startsAtMillis - b.startsAtMillis) });
	keep();
}
async function write(path: string, method: string, body: unknown): Promise<Meeting> {
	const started = epoch;
	const meeting = await ask<Meeting>(path, method, body);
	if (started === epoch) put(meeting);
	return meeting;
}

export interface MeetingWords { title: string; note: string; startsAtMillis: number; lengthMinutes: number; voiceChannelId: string | null; askedUserIds: number[] }
export const createMeeting = (room: string, operationId: string, words: MeetingWords) => write(at(room), 'POST', { operationId, ...words });
export const changeMeeting = (meeting: Meeting, words: MeetingWords) => write(at(meeting.channelId, meeting.meetingId), 'PUT', { expectedRevision: meeting.revision, ...words });
export const cancelMeeting = (meeting: Meeting) => write(`${at(meeting.channelId, meeting.meetingId)}/cancel`, 'POST', { expectedRevision: meeting.revision });
export const peopleToAsk = async (room: string) => (await ask<{ people: { id: number; name: string }[] }>(`${at(room)}/people`)).people;
/** After "somebody changed this meanwhile": what it is now. */
export const lookAgain = lookInto;

/** Coming or not. Shown at once, also without a signal. */
export function press(meeting: Meeting, coming: Coming, lateMinutes = 0): void {
	if (!settle()) return;
	const one: Pressed = { channelId: meeting.channelId, coming, lateMinutes, forStartMillis: meeting.startsAtMillis, pressedAtMillis: Date.now() };
	show({ pressed: { ...book.pressed, [meeting.meetingId]: one } });
	keep();
	void send();
}

let sending = false;
let later: ReturnType<typeof setTimeout> | undefined;
/** Whoever has to be told that an answer did not count. */
let refused: (meeting: Meeting | undefined, error: MeetingError) => void = () => {};
export function onRefused(tell: typeof refused): () => void {
	refused = tell;
	return () => { refused = () => {}; };
}
async function send(): Promise<void> {
	if (sending || !settle()) return;
	sending = true;
	clearTimeout(later);
	const started = epoch;
	let left = false;
	for (const [id, one] of Object.entries(book.pressed)) {
		let done: Meeting | null = null;
		let error: unknown = null;
		try {
			const { channelId, ...answer } = one;
			done = await ask<Meeting>(`${at(channelId, id)}/answer`, 'POST', answer);
		} catch (cause) { error = cause; }
		if (started !== epoch) break;
		if (!done && !(error instanceof MeetingError && final(error.status))) { left = true; continue; }
		// Pressed again while this one was on its way: that one still has to go.
		if (book.pressed[id]?.pressedAtMillis === one.pressedAtMillis) {
			const { [id]: _sent, ...rest } = book.pressed;
			show({ pressed: rest });
		} else left = true;
		if (done) put(done);
		else {
			keep();
			refused(book.meetings.find((meeting) => meeting.meetingId === id), error as MeetingError);
			void lookInto(one.channelId);
		}
	}
	sending = false;
	if (started !== epoch) return void send();
	if (left) later = setTimeout(() => void send(), TRY_AGAIN_MS);
}

/** Takes the news that was told off the list, for every tab and after a reload. False: another tab was first. */
export function tell(news: MeetingNews): boolean {
	const id = newsKey(news);
	show({ news: book.news.filter((one) => newsKey(one) !== id) });
	if (!key) return false;
	const { told } = readKept(key);
	if (told.includes(id)) return false;
	keep({ told: [...told, id].slice(-MOST_TOLD) });
	return true;
}

/** Runs while anybody looks: the shell does as long as somebody is signed in. */
export const meetingBook: Readable<Book> = readable(EMPTY, (set) => {
	publish = set;
	let stopped = false;
	const waiting = new Set<string>();
	let gathering: ReturnType<typeof setTimeout> | undefined;
	const onChange = (payload?: unknown) => {
		const change = payload as { channelId?: unknown; kind?: unknown } | null | undefined;
		if (change?.kind !== 'meetings' || typeof change.channelId !== 'string') return;
		waiting.add(change.channelId);
		gathering ??= setTimeout(() => {
			gathering = undefined;
			const rooms = [...waiting];
			waiting.clear();
			for (const room of rooms) void lookInto(room);
		}, GATHER_MS + Math.random() * SPREAD_MS);
	};
	type RoomSocket = { on: (event: string, fn: (payload?: unknown) => void) => void; off: (event: string, fn: (payload?: unknown) => void) => void };
	let bound: RoomSocket | null = null;
	const stopSocket = socket.subscribe((next: RoomSocket | null) => {
		if (next === bound) return;
		bound?.off(ROOM_CHANGED, onChange);
		bound = next ?? null;
		bound?.on(ROOM_CHANGED, onChange);
	});
	settle();
	set(book);
	// What happened while the connection was away was not announced to this page.
	const refresh = () => { if (!stopped) { void send(); void lookEverywhere(); } };
	const stopConnected = connected.subscribe((now) => { if (now) refresh(); });
	const again = setInterval(() => { if (get(connected) && document.visibilityState === 'visible') refresh(); }, LOOK_AGAIN_MS);
	const stopAuth = onAuthSessionCleared((server) => {
		// Signed out: nothing of it stays behind for whoever uses this device next.
		if (!key?.startsWith(`wabi:meetings:${server}|`)) return;
		try { localStorage.removeItem(key); } catch { /* Nothing was kept. */ }
		epoch++;
		key = null;
		show(EMPTY);
	});
	return () => {
		stopped = true;
		publish = () => {};
		clearTimeout(gathering);
		clearInterval(again);
		clearTimeout(later);
		stopSocket();
		stopConnected();
		stopAuth();
		bound?.off(ROOM_CHANGED, onChange);
	};
});

/** One room's, with what was pressed here laid over them. */
export function meetingsIn(all: Book, room: string): Meeting[] {
	const lay = (meeting: Meeting) => withPressed(meeting, all.pressed[meeting.meetingId], all.me);
	const now = all.meetings.filter((meeting) => meeting.channelId === room);
	const past = (all.past[room] ?? []).filter((old) => !now.some((meeting) => meeting.meetingId === old.meetingId));
	return [...past, ...now].map(lay);
}
