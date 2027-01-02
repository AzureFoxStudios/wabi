import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { get } from 'svelte/store';
import { connected } from '../socketConnectionState';
import type { Meeting } from './meeting';
import type { Question } from './question';

const START = Date.now() + 5 * 3_600_000;
const SERVER = 'https://one.test';
let account: number | null = 1;
let server = SERVER;
/** Sign-ins as the server writes them: the account is in there. */
const tokenOf = (id: number) => `x.${btoa(JSON.stringify({ sub: String(id) }))}.x`;
let stored: number | null = null;
const clearers = new Set<(server: string) => void>();
const realAuth = { ...(await import('../authSession')) };
mock.module('../authSession', () => ({ ...realAuth,
	getAuthToken: () => (account === null ? null : tokenOf(account)), getStoredDbUserId: () => stored,
	onAuthSessionCleared: (fn: (server: string) => void) => { clearers.add(fn); return () => clearers.delete(fn); }
}));
const realServerUrl = { ...(await import('../serverUrl')) };
mock.module('../serverUrl', () => ({ ...realServerUrl, getServerUrl: () => server }));
const { claim, createMeeting, giveHours, keepMeeting, lookBack, meetingBook, meetingsIn, onRefused, press, questionsIn, takeHour, tell, throwAway, usualWeekOf } = await import('./book');
const noWait = spyOn(Math, 'random').mockReturnValue(-0.25);
afterAll(() => { noWait.mockRestore(); });

const meeting = (more: Partial<Meeting> = {}): Meeting => ({
	meetingId: 'm', channelId: 'room', title: 'Boss fight', note: '', state: 'on', startsAtMillis: START, lengthMinutes: 60, voiceChannelId: null,
	askedUserIds: [], answers: [], moves: 0, movedFromMillis: null, keepMillis: null, createdByUserId: 2, updatedByUserId: 2, createdAtMicros: 1, revision: 1, mayChange: false, ...more
});
type Reply = { status?: number; body: unknown } | 'offline';
let reply: (path: string, body: any) => Reply | Promise<Reply>;
const sent: { path: string; body: any; as: string }[] = [];
const kept = new Map<string, string>();
const realFetch = globalThis.fetch;
const realStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const settled = async () => { for (let turn = 0; turn < 20; turn++) await new Promise((done) => setTimeout(done, 0)); };
let stop = () => {};
let full = false;

beforeEach(() => {
	kept.clear();
	sent.length = 0;
	account = 1;
	stored = null;
	server = SERVER;
	full = false;
	Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new Proxy({}, {
		ownKeys: () => [...kept.keys()],
		getOwnPropertyDescriptor: (_, key) => (kept.has(String(key)) ? { configurable: true, enumerable: true, value: kept.get(String(key)) } : undefined),
		get: (_, name) => ({
			getItem: (key: string) => kept.get(key) ?? null,
			setItem: (key: string, value: string) => { if (full) throw new Error('full'); kept.set(key, value); },
			removeItem: (key: string) => void kept.delete(key)
		} as Record<string, unknown>)[String(name)]
	}) });
	globalThis.fetch = (async (url: string, init?: RequestInit) => {
		const path = String(url).replace(`${server}/api/meetings`, '');
		const body = init?.body ? JSON.parse(String(init.body)) : undefined;
		sent.push({ path, body, as: new Headers(init?.headers).get('Authorization') ?? '' });
		const answer = await reply(path, body);
		if (answer === 'offline') throw new TypeError('no way there');
		return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
	}) as typeof fetch;
});
afterEach(() => {
	for (const clear of clearers) clear(server);
	stop();
	connected.set(false);
	globalThis.fetch = realFetch;
	if (realStorage) Object.defineProperty(globalThis, 'localStorage', realStorage); else delete (globalThis as { localStorage?: unknown }).localStorage;
});
const open = async () => { stop = meetingBook.subscribe(() => {}); await settled(); };
const list = (...meetings: Meeting[]) => ({ body: { meetings, nowMillis: Date.now() } });
const mine = () => meetingsIn(get(meetingBook), 'room')[0]?.answers.find((answer) => answer.userId === 1)?.coming;

test('an answer without a signal shows at once, is kept and goes out later', async () => {
	reply = () => list(meeting());
	connected.set(true);
	await open();
	expect(get(meetingBook).available).toBe(true);
	connected.set(false);
	reply = () => 'offline';
	press(meetingsIn(get(meetingBook), 'room')[0], 'yes', 5);
	expect(mine()).toBe('yes');
	await settled();
	expect(Object.keys(get(meetingBook).pressed)).toEqual(['m']);
	expect(JSON.parse([...kept.values()][0]).pressed.m.coming).toBe('yes');

	sent.length = 0;
	reply = (path, body) => path.endsWith('/answer') ? { body: meeting({ answers: [{ userId: 1, coming: body.coming, lateMinutes: body.lateMinutes, atMillis: 1 }] }) } : list(meeting({ answers: [{ userId: 1, coming: 'yes', lateMinutes: 5, atMillis: 1 }] }));
	connected.set(true);
	await settled();
	expect(sent.find((one) => one.path === '/room/m/answer')?.body).toMatchObject({ coming: 'yes', lateMinutes: 5, forMove: 0 });
	expect(sent.find((one) => one.path === '/room/m/answer')?.body.pressedAgoMillis).toBeWithin(0, 10_000);
	expect(get(meetingBook).pressed).toEqual({});
	expect(mine()).toBe('yes');
});

test('what is pressed while an answer is on its way goes out right after it', async () => {
	reply = () => list(meeting(), meeting({ meetingId: 'other' }));
	connected.set(true);
	await open();
	sent.length = 0;
	const ways: (() => void)[] = [];
	reply = (path, body) => new Promise((done) => ways.push(() => done({ body: meeting({ meetingId: path.split('/')[2], answers: [{ userId: 1, coming: body.coming, lateMinutes: body.lateMinutes, atMillis: 1 }] }) })));
	const [one, other] = meetingsIn(get(meetingBook), 'room');
	press(one, 'yes');
	await new Promise((done) => setTimeout(done, 5));
	press(one, 'yes', 5);
	press(other, 'no');
	await settled();
	expect(sent).toHaveLength(1);
	for (let turn = 0; turn < 3; turn++) { ways.shift()?.(); await settled(); }
	expect(sent.map(({ path, body }) => [path, body.coming, body.lateMinutes])).toEqual([['/room/m/answer', 'yes', 0], ['/room/m/answer', 'yes', 5], ['/room/other/answer', 'no', 0]]);
	expect(get(meetingBook).pressed).toEqual({});
});

test('an answer the server will never take goes away, and it is said', async () => {
	reply = () => list(meeting());
	connected.set(true);
	await open();
	const said: number[] = [];
	const quiet = onRefused((_, error) => said.push(error.status));
	reply = (path) => path.endsWith('/answer') ? { status: 409, body: { error: 'moved' } } : list(meeting({ startsAtMillis: START + 1000, moves: 1 }));
	press(meetingsIn(get(meetingBook), 'room')[0], 'yes');
	await settled();
	expect(said).toEqual([409]);
	expect(get(meetingBook).pressed).toEqual({});
	expect(mine()).toBeUndefined();
	quiet();
	// Nobody is there to say it yet: it is said once somebody is.
	press(meetingsIn(get(meetingBook), 'room')[0], 'maybe');
	await settled();
	expect(said).toEqual([409]);
	onRefused((_, error) => said.push(error.status))();
	expect(said).toEqual([409, 409]);
});

test('news is told once, also when everything is read again', async () => {
	reply = () => list(meeting({ askedUserIds: [1] }));
	connected.set(true);
	await open();
	const [news] = get(meetingBook).news;
	expect(news.kind).toBe('asked');
	expect(tell(news)).toBe(true);
	expect(tell(news)).toBe(false);
	connected.set(false);
	connected.set(true);
	await settled();
	expect(get(meetingBook).news).toEqual([]);
});

test('an older server has no meetings', async () => {
	reply = () => ({ status: 404, body: {} });
	connected.set(true);
	await open();
	expect(get(meetingBook).available).toBe(false);
	expect(get(meetingBook).meetings).toEqual([]);
});

test('signing out leaves nothing behind, and the next account sees nothing of it', async () => {
	reply = () => list(meeting());
	connected.set(true);
	await open();
	expect(kept.size).toBe(1);
	for (const clear of clearers) clear(SERVER);
	expect(kept.size).toBe(0);
	expect(get(meetingBook).meetings).toEqual([]);
	account = 7;
	reply = () => list();
	connected.set(false);
	connected.set(true);
	await settled();
	expect(get(meetingBook).me).toBe(7);
	expect(get(meetingBook).meetings).toEqual([]);
});

test('a guest has meetings too, and the sign-in says whose they are, not what another tab stored', async () => {
	account = 9;
	stored = 1;
	reply = () => list(meeting());
	connected.set(true);
	await open();
	expect(get(meetingBook)).toMatchObject({ available: true, me: 9 });
	expect([...kept.keys()]).toEqual([`wabi:meetings:${SERVER}|9`]);
});

test('an answer another tab left behind is neither lost nor overwritten', async () => {
	const key = `wabi:meetings:${SERVER}|1`;
	reply = () => list(meeting());
	connected.set(true);
	await open();
	const left = { channelId: 'room', coming: 'no', lateMinutes: 0, forMove: 0, pressedAtMillis: Date.now() - 1000 };
	kept.set(key, JSON.stringify({ meetings: [], pressed: { m: left }, told: ['x'] }));
	claim('y');
	expect(JSON.parse(kept.get(key)!)).toMatchObject({ pressed: { m: { coming: 'no' } }, told: ['x', 'y'] });
	reply = (path) => (path.endsWith('/answer') ? { body: meeting({ answers: [{ userId: 1, coming: 'no', lateMinutes: 0, atMillis: 1 }] }) } : list(meeting()));
	connected.set(false);
	connected.set(true);
	await settled();
	expect(sent.filter((one) => one.path === '/room/m/answer').map((one) => one.body.coming)).toEqual(['no']);
	expect(JSON.parse(kept.get(key)!).pressed).toEqual({});
});

test('what waits goes along when the same community is reached under another address', async () => {
	reply = () => list(meeting());
	connected.set(true);
	await open();
	reply = () => 'offline';
	press(meetingsIn(get(meetingBook), 'room')[0], 'maybe');
	await settled();
	server = 'https://two.test';
	reply = (path) => (path.endsWith('/answer') ? { body: meeting({ answers: [{ userId: 1, coming: 'maybe', lateMinutes: 0, atMillis: 1 }] }) } : list(meeting()));
	connected.set(false);
	connected.set(true);
	await settled();
	expect(sent.some((one) => one.path === '/room/m/answer' && one.body.coming === 'maybe')).toBe(true);
	expect([...kept.keys()]).toEqual(['wabi:meetings:https://two.test|1']);
});

test('an older look that comes in last does not undo what was done here', async () => {
	reply = () => list(meeting());
	connected.set(true);
	await open();
	let arrive = (_: Reply) => {};
	let looks = 0;
	const made = meeting({ meetingId: 'new', title: 'Made here', createdByUserId: 1, updatedByUserId: 1 });
	reply = (_, body) => (body ? { body: made } : ++looks === 1 ? new Promise<Reply>((done) => { arrive = done; }) : list(meeting(), made));
	connected.set(false);
	connected.set(true);
	await settled();
	expect(looks).toBe(1);
	await createMeeting('room', 'id', { title: 'Made here', note: '', startsAtMillis: START, lengthMinutes: 60, voiceChannelId: null, askedUserIds: [] });
	arrive(list(meeting()));
	await settled();
	expect(meetingsIn(get(meetingBook), 'room').map((one) => one.meetingId).sort()).toEqual(['m', 'new']);
});

test('with a full storage nothing is told twice either', async () => {
	full = true;
	reply = () => list(meeting({ meetingId: 'full', askedUserIds: [1] }));
	connected.set(true);
	await open();
	expect(tell(get(meetingBook).news[0])).toBe(true);
	connected.set(false);
	connected.set(true);
	await settled();
	expect(get(meetingBook).news).toEqual([]);
});

test('an older one can be kept longer or thrown away, and goes by itself when its time is up', async () => {
	const DAY = 86_400_000;
	const long = (meetingId: string, more: Partial<Meeting> = {}) => meeting({ meetingId, startsAtMillis: Date.now() - 5 * DAY, keepMillis: 30 * DAY, ...more });
	const shown = () => meetingsIn(get(meetingBook), 'room').map((one) => `${one.meetingId} ${(one.keepMillis ?? 0) / DAY}`);
	let fails = true;
	reply = (path) => path === '' || path === '/room' ? list(meeting())
		: path.endsWith('past=true') ? (fails ? 'offline' : list(meeting(), long('old'), long('other'), long('up', { keepMillis: 3 * DAY })))
		: path.endsWith('/keep') ? { body: long('old', { keepMillis: 90 * DAY }) }
		: path.endsWith('/other') ? { status: 404, body: { error: 'gone already' } } : { status: 500, body: {} };
	connected.set(true);
	await open();
	expect(await lookBack('room').catch(() => 'not read')).toBe('not read');
	fails = false;
	await lookBack('room', true);
	expect(shown()).toEqual(['old 30', 'other 30', 'm 0']);
	await keepMeeting(long('old'), '90d');
	expect(sent.at(-1)!.body).toEqual({ keepFor: '90d' });
	expect(shown().sort()).toEqual(['m 0', 'old 90', 'other 30']);
	await throwAway(long('other'));
	expect(shown().sort()).toEqual(['m 0', 'old 90']);
	expect(await throwAway(long('old')).catch(() => 'refused')).toBe('refused');
	expect(shown()).toHaveLength(2);
});

test('of two readings of the older ones the newer state wins, and an answer in the room rereads nothing', async () => {
	const DAY = 86_400_000;
	const old = meeting({ meetingId: 'old', startsAtMillis: Date.now() - 5 * DAY });
	const shown = () => meetingsIn(get(meetingBook), 'room').map((one) => one.meetingId);
	const backs: ((reply: Reply) => void)[] = [];
	reply = (path) => path.endsWith('past=true') ? new Promise<Reply>((done) => backs.push(done)) : path.endsWith('/old') ? { body: { gone: true } } : list(meeting());
	expect(await lookBack('room').catch(() => 'not read')).toBe('not read');
	connected.set(true);
	await open();
	const one = lookBack('room'), two = lookBack('room', true);
	expect(one).toBe(two);
	await settled();
	// Thrown away while the answer that still has it is on its way.
	await throwAway(old);
	backs[0](list(meeting(), old));
	await settled();
	expect(backs).toHaveLength(2);
	backs[1](list(meeting()));
	await one;
	expect(shown()).toEqual(['m']);
	// On screen all the time: read again only once the connection was away.
	await lookBack('room');
	expect(backs).toHaveLength(2);
	connected.set(false);
	connected.set(true);
	await settled();
	void lookBack('room');
	await settled();
	expect(backs).toHaveLength(3);
	backs[2](list(meeting()));
	await settled();
});

test('signing out clears a server nobody is looking at as well', () => {
	kept.set('wabi:meetings:https://two.test|4', '{}');
	kept.set('wabi:meetings:https://three.test|4', '{}');
	for (const clear of clearers) clear('https://two.test');
	expect([...kept.keys()]).toEqual(['wabi:meetings:https://three.test|4']);
});

const question = (more: Partial<Question> = {}): Question => ({
	meetingId: 'q', channelId: 'room', title: 'Plan the stall', note: '', askedUserIds: [1], lengthMinutes: 60, voiceChannelId: null, keepMillis: null, showsNames: true,
	firstMillis: START, halves: 16, createdByUserId: 2, createdAtMicros: 1, mayTake: false, mayThrowAway: false, mayAnswer: true, mine: null, answered: 0, hours: [], ...more
});
const both = (...questions: Question[]) => ({ body: { meetings: [], questions, nowMillis: Date.now() } });
const evening = Array.from({ length: 16 }, (_, half) => half < 4);

test('hours marked without a signal show at once, are kept and go out later', async () => {
	reply = () => both(question());
	connected.set(true);
	await open();
	expect(get(meetingBook).news.map((news) => news.kind)).toEqual(['when']);
	reply = () => 'offline';
	giveHours(questionsIn(get(meetingBook), 'room')[0], evening);
	await settled();
	expect(questionsIn(get(meetingBook), 'room')[0]).toMatchObject({ mine: 'DwA=', answered: 1, hours: [{ userId: 1, free: 'DwA=' }] });
	expect(JSON.parse([...kept.values()][0]).given.q.free).toBe('DwA=');
	expect(usualWeekOf()).not.toBeNull();

	sent.length = 0;
	reply = (path, body) => (path.endsWith('/hours') ? { body: question({ mine: body.free, answered: 1, hours: [{ userId: 1, free: body.free, utcOffsetMinutes: 0 }] }) } : both(question({ mine: 'DwA=', answered: 1 })));
	connected.set(false);
	connected.set(true);
	await settled();
	expect(sent.filter((one) => one.path === '/room/questions/q/hours').map((one) => one.body.free)).toEqual(['DwA=']);
	expect(get(meetingBook).given).toEqual({});
	expect(JSON.parse([...kept.values()][0]).given).toEqual({});
	expect(questionsIn(get(meetingBook), 'room')[0].mine).toBe('DwA=');
});

test('hours for a question that is gone are said to be too late', async () => {
	reply = () => both(question());
	connected.set(true);
	await open();
	const said: unknown[] = [];
	const quiet = onRefused((about, error) => said.push([about?.title, error.status]));
	reply = (path) => (path.endsWith('/hours') ? { status: 404, body: { error: 'gone' } } : both());
	giveHours(questionsIn(get(meetingBook), 'room')[0], evening);
	await settled();
	expect(said).toEqual([['Plan the stall', 404]]);
	expect(get(meetingBook)).toMatchObject({ given: {}, questions: [] });
	quiet();
});

test('once an hour is taken the question is a meeting, also when an older look comes in last', async () => {
	reply = () => both(question({ createdByUserId: 1, mayTake: true }));
	connected.set(true);
	await open();
	let arrive = (_: Reply) => {};
	let looks = 0;
	const made = meeting({ meetingId: 'q', title: 'Plan the stall', createdByUserId: 1, updatedByUserId: 1 });
	reply = (path) => path.endsWith('/take') ? { body: made } : ++looks === 1 ? new Promise<Reply>((done) => { arrive = done; }) : { body: { meetings: [made], questions: [], nowMillis: Date.now() } };
	connected.set(false);
	connected.set(true);
	await settled();
	await takeHour(questionsIn(get(meetingBook), 'room')[0], START);
	arrive(both(question({ createdByUserId: 1, mayTake: true })));
	await settled();
	expect(questionsIn(get(meetingBook), 'room')).toEqual([]);
	expect(meetingsIn(get(meetingBook), 'room').map((one) => one.meetingId)).toEqual(['q']);
});

test('a server that cannot look for an hour says so by not naming any', async () => {
	reply = () => list(meeting());
	connected.set(true);
	await open();
	expect(get(meetingBook).questions).toBeNull();
});

test('an answer that comes back after the room was read again does not bring back what is gone', async () => {
	reply = () => both(question());
	connected.set(true);
	await open();
	let arrive = (_: Reply) => {};
	reply = (path) => (path.endsWith('/hours') ? new Promise<Reply>((done) => { arrive = done; }) : both());
	giveHours(questionsIn(get(meetingBook), 'room')[0], evening);
	await settled();
	// Somebody took the hour meanwhile.
	connected.set(false);
	connected.set(true);
	await settled();
	arrive({ body: question({ mine: 'DwA=', answered: 1 }) });
	await settled();
	expect(get(meetingBook)).toMatchObject({ given: {}, questions: [] });
});

test('marked again while the first is long on its way, the later one is not dated before it', async () => {
	reply = () => both(question());
	connected.set(true);
	await open();
	sent.length = 0;
	const ways: (() => void)[] = [];
	reply = (path, body) => (path.endsWith('/hours') ? new Promise<Reply>((done) => ways.push(() => done({ body: question({ mine: body.free, answered: 1 }) }))) : both(question()));
	const one = questionsIn(get(meetingBook), 'room')[0];
	giveHours(one, evening);
	await settled();
	giveHours(one, evening.map((can) => !can));
	await new Promise((done) => setTimeout(done, 120));
	ways.shift()!();
	await settled();
	expect(sent).toHaveLength(2);
	expect(sent[1].body.pressedAgoMillis).toBeLessThan(100);
	ways.shift()!();
	await settled();
	expect(get(meetingBook).given).toEqual({});
});
