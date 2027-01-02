/**
 * Every meeting that lies ahead in the rooms this account can open, kept on the device. It is read
 * once when Wabi connects; after that only a room where something changed is read again, so without
 * a signal everything is still there.
 *
 * Coming or not, and when somebody can, is written down here first and sent when there is a connection.
 * The last press counts.
 */
import { get, readable, type Readable } from 'svelte/store';
import { fetchWithTimeout } from '$lib/api/utils';
import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
import { callAccountId } from '$lib/callIdentity';
import { ROOM_CHANGED } from '$lib/roomChanges';
import { getServerUrl } from '$lib/serverUrl';
import { connected, socket } from '$lib/socketConnectionState';
import { dropKept, isKeptOf, keptUnder, readKept, writeKept } from './keep';
import { packed, usualWeek, type Free } from './hours';
import { DAY, endOf, goneAt, newsFor, newsKey as meetingNewsKey, withPressed, type Coming, type Meeting, type MeetingNews, type Pressed } from './meeting';
import { isOpen, questionNewsFor, withGiven, type Given, type Question, type QuestionNews } from './question';

export type News = MeetingNews | QuestionNews;
export const newsKey = (news: News) => ('question' in news ? `${news.kind}:${news.question.meetingId}` : meetingNewsKey(news));

export interface Book {
	/** Null while it is not known. False with a server that has no meetings. */
	available: boolean | null;
	me: number | null;
	meetings: Meeting[];
	/** An hour somebody looks for. Null with a server that cannot do that. */
	questions: Question[] | null;
	/** Over for more than a day, by room, once somebody read back that far. */
	past: Record<string, Meeting[]>;
	pressed: Record<string, Pressed>;
	given: Record<string, Given>;
	news: News[];
}
const EMPTY: Book = { available: null, me: null, meetings: [], questions: null, past: {}, pressed: {}, given: {}, news: [] };

/** Everybody hears of a change in the same moment; asked for in the same moment it would be a rush. [at least, and up to so much more] */
const SOON_MS = [250, 1000];
/** A room that nobody has open here can wait, and several answers in it become one look. */
const LATER_MS = [3000, 5000];
const LOOK_AGAIN_MS = 10 * 60_000;
const TRY_AGAIN_MS = 20_000;
/** So many pieces of news are remembered as told. */
const MOST_TOLD = 200;
const spread = ([least, more]: number[]) => least + Math.random() * more;

export class MeetingError extends Error {
	/** `code`: what an account wrote too much of (limitRefusal.ts). */
	constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}
/** Trying again later would not change the answer. */
const final = (status: number) => status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;

async function ask<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
	const server = getServerUrl();
	const headers: Record<string, string> = { Authorization: `Bearer ${getAuthToken(server) ?? ''}` };
	if (body !== undefined) headers['Content-Type'] = 'application/json';
	const response = await fetchWithTimeout(`${server}/api/meetings${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
	const answer = await response.json().catch(() => null);
	if (!response.ok) throw new MeetingError(response.status, String(answer?.error ?? ''), answer?.code);
	return answer as T;
}
const at = (...parts: string[]) => parts.map((part) => `/${encodeURIComponent(part)}`).join('');

let book = EMPTY;
let key: string | null = null;
let publish: (next: Book) => void = () => {};
/** Goes up when another account or server takes over: an answer from before belongs to nobody here. */
let epoch = 0;
/** How far this device's clock is off. A second or two is only the way there and back. */
let clockIsOff = 0;
export const serverNow = () => Date.now() + (Math.abs(clockIsOff) > TRY_AGAIN_MS ? clockIsOff : 0);

/** Counts what is asked for and written, to tell which of two answers is the newer one. */
let turn = 0;
/** The turn that what is shown of a room is from, and the same for all rooms together. */
let fresh = new Map<string, number>();
let allFresh = 0;
const freshOf = (room: string) => Math.max(fresh.get(room) ?? 0, allFresh);
/** One look at a time for a room, or for everything (`''`); what comes in meanwhile makes it look once more. */
let looks = new Map<string, { again: boolean; done: Promise<void> }>();

function show(next: Partial<Book>): void {
	book = { ...book, ...next };
	publish(book);
}
type Waiting = Pick<Book, 'pressed' | 'given'>;
/** Of two presses for one meeting the later one. */
function later<One extends Pressed | Given>(one: Record<string, One>, other: Record<string, One>): Record<string, One> {
	const all = { ...one };
	for (const [id, press] of Object.entries(other)) if (!all[id] || all[id].pressedAtMillis <= press.pressedAtMillis) all[id] = press;
	return all;
}
const laterOf = (one: Waiting, other: Waiting): Waiting => ({ pressed: later(one.pressed, other.pressed), given: later(one.given, other.given) });
const without = <One extends Pressed | Given>(all: Record<string, One>, sent: Record<string, One> = {}) =>
	Object.fromEntries(Object.entries(all).filter(([id, one]) => !(sent[id] && one.pressedAtMillis <= sent[id].pressedAtMillis)));
/** Another tab may have told something or taken an answer meanwhile: that stays. `sent` is no longer waiting. */
function keep(sent: Partial<Waiting> = {}): void {
	if (!key) return;
	const kept = readKept(key);
	const { pressed, given } = laterOf(kept, book);
	writeKept(key, { ...kept, meetings: book.meetings, questions: book.questions ?? [], pressed: without(pressed, sent.pressed), given: without(given, sent.given) });
}

function startOver(): void {
	epoch++;
	unsaid.length = 0;
	fresh = new Map();
	allFresh = 0;
	looks = new Map();
	backs = new Map();
}
/** Whose meetings these are now. The sign-in says it: a guest has no number stored, and two tabs can have two accounts. */
function settle(): boolean {
	const server = getServerUrl();
	const account = callAccountId(server);
	const now = account === null ? null : keptUnder(server, account);
	if (now !== key) {
		const before = key;
		const moved = before !== null && now !== null && account === book.me;
		startOver();
		key = now;
		const kept = now ? readKept(now) : null;
		if (moved && kept && now) {
			// The same community under another address, without a reload: what waits goes along.
			const old = readKept(before);
			show(laterOf(laterOf(kept, old), book));
			writeKept(now, { meetings: book.meetings, questions: book.questions ?? [], pressed: book.pressed, given: book.given, usual: kept.usual ?? old.usual, told: [...new Set([...kept.told, ...old.told])].slice(-MOST_TOLD) });
			dropKept(before);
		} else show({ ...EMPTY, me: account, meetings: kept?.meetings ?? [], questions: kept?.questions ?? null, pressed: kept?.pressed ?? {}, given: kept?.given ?? {} });
	}
	return key !== null;
}

const mine = (meeting: Meeting) => withPressed(meeting, book.pressed[meeting.meetingId], book.me);
const byStart = (a: Meeting, b: Meeting) => a.startsAtMillis - b.startsAtMillis;

interface Read { meetings: Meeting[]; questions?: Question[] }
/** What was read about one room, or about every room. False: something newer is there already. */
function take({ meetings: rows, questions: asked }: Read, room: string | null, now: number, started: number): boolean {
	if (room !== null && freshOf(room) > started) return false;
	const before = book.meetings;
	const isNews = (id: string) => (room === null ? (fresh.get(id) ?? 0) <= started : id === room);
	const taken = rows.filter((meeting) => isNews(meeting.channelId));
	const meetings = [...before.filter((meeting) => !isNews(meeting.channelId)), ...taken].sort(byStart);
	const questions = !asked ? null : [...(book.questions ?? []).filter((question) => !isNews(question.channelId)), ...asked.filter((question) => isNews(question.channelId))];
	if (room === null) allFresh = Math.max(allFresh, started); else fresh.set(room, started);
	const past = { ...book.past };
	// It was over a day ago while the page stayed open: it goes to the others of its room.
	for (const old of before) if (past[old.channelId] && endOf(old) + DAY <= now && !meetings.some((meeting) => meeting.meetingId === old.meetingId)) past[old.channelId] = [...past[old.channelId], old];
	const { me } = book;
	const news = me === null ? [] : [...newsFor(before.map(mine), taken.map(mine), me, now), ...questionNewsFor((questions ?? []).map((question) => withGiven(question, book.given[question.meetingId], me)), me, now)].filter((one) => !isTold(newsKey(one)) && !book.news.some((other) => newsKey(other) === newsKey(one)));
	show({ available: true, meetings, questions, past, news: [...book.news, ...news] });
	keep();
	return true;
}

const failed = new Set<string>();
let tryAgain: ReturnType<typeof setTimeout> | undefined;
/** Reads one room, or everything (`''`). */
function look(room: string): Promise<void> {
	if (!settle()) return Promise.resolve();
	const running = looks.get(room);
	if (running) { running.again = true; return running.done; }
	const one = { again: false, done: Promise.resolve() };
	looks.set(room, one);
	one.done = (async () => {
		const mineToTell = epoch;
		do {
			one.again = false;
			const started = ++turn;
			try {
				const { nowMillis, ...read } = await ask<Read & { nowMillis: number }>(room ? at(room) : '');
				if (mineToTell !== epoch) return;
				clockIsOff = nowMillis - Date.now();
				failed.delete(room);
				if (!take(read, room || null, nowMillis, started)) one.again = true;
				// An older one may have been thrown away or be kept longer. Nobody said so while the connection was away.
				if (room) pastMayDiffer(room); else for (const one of backs.keys()) pastMayDiffer(one, true);
			} catch (error) {
				if (mineToTell !== epoch) return;
				const status = error instanceof MeetingError ? error.status : 0;
				if (!room && status === 404) show({ available: false }); // An older server has no meetings; nothing of them is shown then.
				else if (room && (status === 403 || status === 404)) take({ meetings: [], questions: book.questions ? [] : undefined }, room, serverNow(), started); // Closed to this account since, or gone.
				else if (!final(status)) {
					failed.add(room);
					tryAgain ??= setTimeout(() => {
						tryAgain = undefined;
						const rooms = [...failed];
						failed.clear();
						// Without a connection there is nothing to try; coming back reads everything.
						if (get(connected)) for (const missed of rooms) void look(missed);
					}, spread([TRY_AGAIN_MS, TRY_AGAIN_MS / 2]));
				}
			}
		} while (one.again);
	})().finally(() => { if (looks.get(room) === one) looks.delete(room); });
	return one.done;
}
/** After "somebody changed this meanwhile": what it is now. */
export async function lookAgain(room: string, id: string): Promise<Meeting | undefined> {
	await look(room);
	return book.meetings.find((meeting) => meeting.meetingId === id);
}

/**
 * What is over in a room, read when somebody wants to see that far back: the first time, and then only if
 * something may have changed and it was long ago, or when they ask (`again`). Nobody rereads 200 old
 * meetings because one person says "Coming".
 */
interface Back { at: number; stale: boolean; failedAt: number; running: Promise<void> | null }
let backs = new Map<string, Back>();
export function lookBack(room: string, again = false): Promise<void> {
	if (!settle() || !book.available) return Promise.reject(new MeetingError(0, 'Not read'));
	const back = backs.get(room) ?? { at: 0, stale: true, failedAt: 0, running: null };
	backs.set(room, back);
	if (back.running) return back.running;
	const wanted = again || (back.stale && Date.now() - back.at > LOOK_AGAIN_MS && Date.now() - back.failedAt > TRY_AGAIN_MS);
	if (!wanted) return Promise.resolve();
	const started = epoch;
	back.running = (async () => {
		try {
			let rows: Meeting[];
			let now: number;
			// Changed while the answer was on its way: that answer is from before.
			do {
				back.stale = false;
				({ meetings: rows, nowMillis: now } = await ask<{ meetings: Meeting[]; nowMillis: number }>(`${at(room)}?past=true`));
				if (started !== epoch) throw new MeetingError(0, 'Not read');
			} while (back.stale);
			back.at = Date.now();
			show({ past: { ...book.past, [room]: rows.filter((meeting) => endOf(meeting) + DAY <= now) } });
		} catch (error) {
			back.stale = true;
			back.failedAt = Date.now();
			throw error;
		} finally { back.running = null; }
	})();
	return back.running;
}
/** What was read of a room's older ones may no longer be so. `now`: and it is read again when it is next on screen. */
function pastMayDiffer(room: string, now = false): void {
	const back = backs.get(room);
	if (!back) return;
	back.stale = true;
	if (now) back.at = 0;
}

/** The answer to something done here is newer than what was asked for before it came. `gone`: it was thrown away. */
function put(meeting: Meeting, gone = false): void {
	fresh.set(meeting.channelId, ++turn);
	pastMayDiffer(meeting.channelId);
	const others = (rows: Meeting[]) => rows.filter((old) => old.meetingId !== meeting.meetingId);
	const older = book.past[meeting.channelId];
	const isPast = !gone && !!older && endOf(meeting) + DAY <= serverNow();
	show({
		// An hour was taken: what was the question is the meeting now.
		questions: book.questions?.filter((question) => question.meetingId !== meeting.meetingId) ?? null,
		meetings: gone || isPast ? others(book.meetings) : [...others(book.meetings), meeting].sort(byStart),
		past: older ? { ...book.past, [meeting.channelId]: isPast ? [...others(older), meeting].sort(byStart) : others(older) } : book.past
	});
}
function putQuestion(question: Question, gone = false): void {
	fresh.set(question.channelId, ++turn);
	const others = (book.questions ?? []).filter((old) => old.meetingId !== question.meetingId);
	show({ questions: gone ? others : [...others, question] });
}
async function write(path: string, method: string, body: unknown): Promise<Meeting> {
	const started = epoch;
	const meeting = await ask<Meeting>(path, method, body);
	if (started === epoch) { put(meeting); keep(); }
	return meeting;
}

export interface MeetingWords { title: string; note: string; startsAtMillis: number; lengthMinutes: number; voiceChannelId: string | null; askedUserIds: number[]; keepFor?: string }
export const createMeeting = (room: string, operationId: string, words: MeetingWords) => write(at(room), 'POST', { operationId, ...words });
export const changeMeeting = (meeting: Meeting, words: MeetingWords) => write(at(meeting.channelId, meeting.meetingId), 'PUT', { expectedRevision: meeting.revision, ...words });
export const cancelMeeting = (meeting: Meeting) => write(`${at(meeting.channelId, meeting.meetingId)}/cancel`, 'POST', { expectedRevision: meeting.revision });
export const keepMeeting = (meeting: Meeting, keepFor: string) => write(`${at(meeting.channelId, meeting.meetingId)}/keep`, 'POST', { keepFor });
export async function throwAway(meeting: Meeting): Promise<void> {
	const started = epoch;
	// Somebody was faster, or its time was up: then it is gone as well.
	await ask(at(meeting.channelId, meeting.meetingId), 'DELETE').catch((error) => { if (!(error instanceof MeetingError && error.status === 404)) throw error; });
	if (started === epoch) { put(meeting, true); keep(); }
}

export interface QuestionWords extends Omit<MeetingWords, 'startsAtMillis'> { showsNames: boolean; firstMillis: number; halves: number }
export async function askForHours(room: string, operationId: string, words: QuestionWords): Promise<Question> {
	const started = epoch;
	const question = await ask<Question>(at(room, 'questions'), 'POST', { operationId, ...words });
	if (started === epoch) { putQuestion(question); keep(); }
	return question;
}
export const takeHour = (question: Question, startsAtMillis: number) => write(`${at(question.channelId, 'questions', question.meetingId)}/take`, 'POST', { startsAtMillis });
export async function throwAwayQuestion(question: Question): Promise<void> {
	const started = epoch;
	await ask(at(question.channelId, 'questions', question.meetingId), 'DELETE').catch((error) => { if (!(error instanceof MeetingError && error.status === 404)) throw error; });
	if (started === epoch) { putQuestion(question, true); keep(); }
}
export const peopleToAsk = async (room: string) => (await ask<{ people: { id: number; name: string }[] }>(`${at(room)}/people`)).people;

/** Coming or not. Shown at once, also without a signal. */
export function press(meeting: Meeting, coming: Coming, lateMinutes = 0): void {
	if (!settle()) return;
	const one: Pressed = { channelId: meeting.channelId, coming, lateMinutes, forMove: meeting.moves, pressedAtMillis: Date.now() };
	show({ pressed: { ...book.pressed, [meeting.meetingId]: one } });
	keep();
	void send();
}

/** When I can. Shown at once as well, and the next question begins with the same week. */
export function giveHours(question: Question, free: Free): void {
	if (!settle() || !key) return;
	const one: Given = { channelId: question.channelId, free: packed(free), utcOffsetMinutes: -new Date(question.firstMillis).getTimezoneOffset(), pressedAtMillis: Date.now() };
	show({ given: { ...book.given, [question.meetingId]: one } });
	keep();
	// "None of these" says something about this week, not about how it usually is.
	if (free.some(Boolean)) { const kept = readKept(key); writeKept(key, { ...kept, usual: usualWeek(free, question, kept.usual) }); }
	void send();
}
export const usualWeekOf = (): string | null => (settle() && key ? readKept(key).usual : null);

/**
 * When the last answer for each came back. The server dates a press by when it arrives: a later press of the same
 * person must not look older than one that was long on its way.
 */
const arrived = new Map<string, number>();
let sending = false;
/** Somebody pressed, or the connection came back, while answers were on their way: they go out once more right after. */
let sendMore = false;
let sendLater: ReturnType<typeof setTimeout> | undefined;
/** Whoever has to be told that an answer did not count. What says so may come later than the refusal. */
type Refused = (about: Meeting | Question | undefined, error: MeetingError) => void;
let refused: Refused | null = null;
const unsaid: Parameters<Refused>[] = [];
export function onRefused(tell: Refused): () => void {
	refused = tell;
	for (const one of unsaid.splice(0)) tell(...one);
	return () => { if (refused === tell) refused = null; };
}
async function send(): Promise<void> {
	if (sending) { sendMore = true; return; }
	if (!settle()) return;
	sending = true;
	sendMore = false;
	clearTimeout(sendLater);
	const started = epoch;
	let left = false;
	// Another tab that was closed may have left one.
	const { pressed, given } = laterOf(readKept(key!), book);
	if (Object.keys(pressed).length !== Object.keys(book.pressed).length || Object.keys(given).length !== Object.keys(book.given).length) show({ pressed, given });
	const all = [
		...Object.entries(pressed).map(([id, one]) => ({ what: 'pressed' as const, id, one })),
		...Object.entries(given).map(([id, one]) => ({ what: 'given' as const, id, one }))
	];
	for (const { what, id, one } of all) {
		const began = ++turn;
		let done: Meeting | Question | null = null;
		let error: unknown = null;
		try {
			const { channelId, pressedAtMillis, ...answer } = one;
			const path = what === 'pressed' ? `${at(channelId, id)}/answer` : `${at(channelId, 'questions', id)}/hours`;
			done = await ask<Meeting | Question>(path, 'POST', { ...answer, pressedAgoMillis: Math.max(0, Date.now() - Math.max(pressedAtMillis, arrived.get(id) ?? 0)) });
		} catch (cause) { error = cause; }
		// Not when nothing came back: what was marked without a signal keeps the moment it was marked.
		if (done) arrived.set(id, Date.now());
		if (started !== epoch) break;
		if (!done && !(error instanceof MeetingError && final(error.status))) { left = true; continue; }
		// The room was read meanwhile, and this answer may be from before that.
		if (done && freshOf(one.channelId) > began) await look(one.channelId);
		else if (done) { if (what === 'pressed') put(done as Meeting); else putQuestion(done as Question); }
		if (started !== epoch) break;
		// Pressed again while this one was on its way: that one stays, and goes next.
		if (book[what][id]?.pressedAtMillis === one.pressedAtMillis) {
			const { [id]: _sent, ...rest } = book[what];
			show({ [what]: rest });
		}
		keep({ [what]: { [id]: one } });
		if (!done) {
			const about = what === 'pressed' ? book.meetings : book.questions;
			const why: Parameters<Refused> = [about?.find((other) => other.meetingId === id), error as MeetingError];
			if (refused) refused(...why); else unsaid.push(why);
			void look(one.channelId);
		}
	}
	sending = false;
	if (started !== epoch || sendMore) return void send();
	if (left) sendLater = setTimeout(() => void send(), TRY_AGAIN_MS);
}

/** Also on the page itself: a device whose storage is full would say everything again and again. */
const toldHere = new Set<string>();
export const isTold = (id: string) => toldHere.has(`${key} ${id}`) || (key !== null && readKept(key).told.includes(id));
/** For one tab of this device, once. */
export function claim(id: string): boolean {
	if (!key || isTold(id)) return false;
	toldHere.add(`${key} ${id}`);
	const kept = readKept(key);
	writeKept(key, { ...kept, told: [...kept.told, id].slice(-MOST_TOLD) });
	return true;
}
/** Takes the news off the list. False: it was told already, before a reload or in another tab. */
export function tell(news: News): boolean {
	const id = newsKey(news);
	const first = claim(id);
	if (book.news.some((one) => newsKey(one) === id)) show({ news: book.news.filter((one) => newsKey(one) !== id) });
	return first;
}

/** What takes the last notice about a meeting or question off the screen: whoever has opened it needs none. */
export const notices = new Map<string, () => void>();

const waiting = new Map<string, ReturnType<typeof setTimeout>>();
const seenNow = new Map<string, number>();
function lookIn(room: string, wait: number[]): void {
	clearTimeout(waiting.get(room));
	waiting.set(room, setTimeout(() => { waiting.delete(room); void look(room); }, spread(wait)));
}
/** Somebody has this room before them until they give it back. */
export function onScreen(room: string): () => void {
	seenNow.set(room, (seenNow.get(room) ?? 0) + 1);
	if (waiting.has(room)) lookIn(room, [0, 0]);
	return () => {
		const left = (seenNow.get(room) ?? 1) - 1;
		if (left) seenNow.set(room, left); else seenNow.delete(room);
	};
}

onAuthSessionCleared((server) => {
	if (!isKeptOf(key, server)) return;
	startOver();
	key = null;
	show(EMPTY);
});

/** Runs while anybody looks: the shell does as long as somebody is signed in. */
export const meetingBook: Readable<Book> = readable(EMPTY, (set) => {
	publish = set;
	const onChange = (payload?: unknown) => {
		const change = payload as { channelId?: unknown; kind?: unknown } | null | undefined;
		if (change?.kind !== 'meetings' || typeof change.channelId !== 'string') return;
		if (!waiting.has(change.channelId)) lookIn(change.channelId, seenNow.has(change.channelId) ? SOON_MS : LATER_MS);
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
	let back: ReturnType<typeof setTimeout> | undefined;
	const refresh = () => { void send(); void look(''); };
	const stopConnected = connected.subscribe((now) => {
		clearTimeout(back);
		if (!now) return;
		// After a restart of the server everybody comes back in the same second.
		if (book.available === null) refresh(); else back = setTimeout(refresh, spread(SOON_MS));
	});
	const again = setInterval(() => { if (get(connected) && document.visibilityState === 'visible') refresh(); }, LOOK_AGAIN_MS);
	return () => {
		publish = () => {};
		clearTimeout(back);
		clearInterval(again);
		clearTimeout(sendLater);
		clearTimeout(tryAgain);
		tryAgain = undefined;
		for (const timer of waiting.values()) clearTimeout(timer);
		waiting.clear();
		stopSocket();
		stopConnected();
		bound?.off(ROOM_CHANGED, onChange);
	};
});

/** One room's, with what was pressed here laid over them. */
export function meetingsIn(all: Book, room: string): Meeting[] {
	const lay = (meeting: Meeting) => withPressed(meeting, all.pressed[meeting.meetingId], all.me);
	const now = all.meetings.filter((meeting) => meeting.channelId === room);
	const past = (all.past[room] ?? []).filter((old) => !now.some((meeting) => meeting.meetingId === old.meetingId));
	return [...past, ...now].filter((meeting) => goneAt(meeting) > serverNow()).map(lay);
}
/** What is looked for in one room, with what was marked here laid over it. */
export const questionsIn = (all: Book, room: string): Question[] => (all.questions ?? [])
	.filter((question) => question.channelId === room && isOpen(question, serverNow()))
	.map((question) => withGiven(question, all.given[question.meetingId], all.me));
