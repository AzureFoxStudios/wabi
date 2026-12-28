import { describe, expect, test } from 'bun:test';
import {
	batchNames, dropLongerThan, interpretSignResponse, isSmallUrl, isWaiting, linkEnd, markedPlainPath, needsRenewal, photoUrl, plainUploadText, plainUploadUrl, realUrl, smallUrl, uploadNameOf, waitingUrl
} from './uploadLinks';
import { createUploadLinks } from './uploadLinkStore';
import { fetchUpload } from './fetchSigned';
import { planResume } from './mediaResume';
import { rewriteAddresses } from './uploadKeeper';
import { boosterPath } from '../boosterBudget';

const SIGNED = '?lk=1&le=5000&lu=2&lsi=a-b&li=3&ls=ab';
const A = 'https://a.example';
const B = 'https://b.example';
const HOUR = 3600;

describe('addresses', () => {
	test('the name of a file, by the same rule as the server', () => {
		expect(uploadNameOf('/uploads/a.png')).toBe('a.png');
		expect(uploadNameOf(`/uploads/a.png${SIGNED}`)).toBe('a.png');
		expect(uploadNameOf('/uploads/a%20b.png#t=1')).toBe('a b.png');
		for (const no of ['', null, '/uploads/', '/uploads/x/a.png', '/uploads/..', '/uploads/a%2Fb', '/api/a.png', `/uploads/${'x'.repeat(256)}`]) {
			expect(uploadNameOf(no)).toBeNull();
		}
		expect(markedPlainPath('a.png')).toBe('/uploads/a.png?lk=0');
		expect(linkEnd(`/uploads/a.png${SIGNED}`)).toBe(5000);
		expect(linkEnd('/uploads/a.png?lk=0')).toBeNull();
	});

	test('only the signed part is taken off', () => {
		for (const [url, plain] of [
			[`/uploads/a.png${SIGNED}`, '/uploads/a.png'],
			['/uploads/a.png?lk=0', '/uploads/a.png'],
			[`${A}/uploads/a.png${SIGNED}`, `${A}/uploads/a.png`],
			['/uploads/a.png?v=2', '/uploads/a.png?v=2'],
			['/uploads/a.png?lk=1&v=2', '/uploads/a.png?lk=1&v=2'],
			['https://media.example/x.gif?lk=1', 'https://media.example/x.gif?lk=1'],
			['/uploads/a.png', '/uploads/a.png']
		]) expect(plainUploadUrl(url)).toBe(plain);
		expect(plainUploadText(`see ${A}/uploads/a.png${SIGNED} and (/uploads/b.png?lk=0), ok?`)).toBe(`see ${A}/uploads/a.png and (/uploads/b.png), ok?`);
		expect(plainUploadText('no file here?lk=1')).toBe('no file here?lk=1');
	});

	test('the small copy goes by the address of its photo', () => {
		for (const photo of ['/uploads/a.jpg', '/uploads/a.jpg?lk=0', `${A}/uploads/a.jpg${SIGNED}`]) {
			const small = smallUrl(photo);
			expect(small.endsWith(photo.includes('?') ? '&size=small' : '?size=small')).toBe(true);
			expect([smallUrl(small), photoUrl(small)]).toEqual([small, photo]);
			expect([isSmallUrl(small), isSmallUrl(photo)]).toEqual([true, false]);
			expect(plainUploadUrl(small)).toBe(plainUploadUrl(photo));
			expect(uploadNameOf(small.replace(A, ''))).toBe('a.jpg');
			// While its link is on the way.
			expect(realUrl(smallUrl(waitingUrl(photo)))).toBe(small);
			expect(isWaiting(smallUrl(waitingUrl(photo)))).toBe(true);
		}
		for (const other of ['', 'blob:https://a.example/uploads/1', 'data:image/png;base64,AA/uploads/AA', 'https://b.example/x.png']) expect(smallUrl(other)).toBe(other);
		expect(plainUploadText(`see /uploads/a.jpg${SIGNED}&size=small now`)).toBe('see /uploads/a.jpg now');
	});

	test('every file address in a style or srcset is rewritten, and nothing else', () => {
		const sign = (url: string) => `<${url}>`;
		expect(rewriteAddresses('style', `background-image: url("${A}/uploads/a.png?lk=0"); color: red`, sign)).toBe(`background-image: url("<${A}/uploads/a.png?lk=0>"); color: red`);
		expect(rewriteAddresses('srcset', '/uploads/a.png 1x, /uploads/b.png 2x', sign)).toBe('</uploads/a.png> 1x, </uploads/b.png> 2x');
		expect(rewriteAddresses('style', 'url(https://elsewhere.example/x.png)', sign)).toBe('url(https://elsewhere.example/x.png)');
	});
});

describe('when a link is renewed', () => {
	test('at the time the server names, a little earlier for some', () => {
		const left = (seconds: number) => ({ path: '', expiresAt: seconds * 1000 });
		for (const jitter of [0, 0.3, 0.499, 0.9]) {
			expect(needsRenewal(left(30 * 60), 0, 900, jitter)).toBe(false);
			expect(needsRenewal(left(14 * 60), 0, 900, jitter)).toBe(true);
			expect(needsRenewal(left(6 * HOUR), 0, 10_800, jitter)).toBe(false);
			expect(needsRenewal(left(3 * HOUR - 60), 0, 10_800, jitter)).toBe(true);
		}
	});

	test('links longer than a new, shorter setting are dropped', () => {
		const links = new Map([['long', { path: 'l', expiresAt: 5 * HOUR * 1000 }], ['short', { path: 's', expiresAt: 40 * 60_000 }]]);
		dropLongerThan(links, 0, HOUR);
		expect([...links.keys()]).toEqual(['short']);
	});

	test('450 names travel in 3 requests', () => {
		expect(batchNames(Array.from({ length: 450 }, (_, n) => `${n}`)).map((batch) => batch.length)).toEqual([200, 200, 50]);
	});
});

test('what a server can answer', () => {
	expect(interpretSignResponse(404, null, 0)).toEqual({ kind: 'old' });
	expect(interpretSignResponse(405, null, 0)).toEqual({ kind: 'old' });
	expect(interpretSignResponse(401, null, 0)).toEqual({ kind: 'refresh' });
	expect(interpretSignResponse(200, { needsRefresh: true, links: {} }, 0)).toEqual({ kind: 'refresh' });
	for (const status of [400, 403, 429, 500, 503]) expect(interpretSignResponse(status, null, 0)).toEqual({ kind: 'failed' });
	// The time left is counted from now by this device, whatever its clock says.
	const answer = interpretSignResponse(200, {
		plainLinksWork: false, linkSeconds: 3600, renewBeforeSeconds: 900,
		links: { 'a.png': { url: `/uploads/a.png${SIGNED}`, expiresAt: 1, secondsLeft: 60 }, 'b.png': { url: 'https://elsewhere.example/b.png', secondsLeft: 60 }, 'c.png': { url: `/uploads/other.png${SIGNED}`, secondsLeft: 60 } }
	}, 1_000_000);
	expect(answer.kind === 'links' && [answer.mode, [...answer.links]]).toEqual(['signed', [['a.png', { path: `/uploads/a.png${SIGNED}`, expiresAt: 1_060_000 }]]]);
});

test('a link is only ever put on a whole address, never into the middle of somebody else\'s', () => {
	const change = (url: string) => (url.startsWith('/uploads/') || url.startsWith(`${A}/uploads/`) ? `${url}?KEY` : url);
	const theirs = ['https://elsewhere.example/x,/uploads/a.png', "https://elsewhere.example/('/uploads/a.png", `https://elsewhere.example/?u=${A}/uploads/a.png`, 'https://elsewhere.example/x)/uploads/a.png'];
	for (const url of theirs) {
		for (const attribute of ['src', 'href', 'poster', 'srcset']) expect(rewriteAddresses(attribute, url, change)).toBe(url);
		expect(rewriteAddresses('style', `background: url("${url}")`, change)).toBe(`background: url("${url}")`);
	}
	expect(rewriteAddresses('style', 'background: url("https://elsewhere.example/\\22 url(/uploads/a.png)")', change)).not.toContain('KEY');
	// A `url(…)` inside a text of a style is no address; a hostile profile picture tried this.
	for (const style of ["--q:'https://elsewhere.example/?url(/uploads/a.png)'; background: image-set(var(--q) 1x)", 'x: "url(/uploads/a.png)"', '/* url(/uploads/a.png) */ color: red', "--q:'open url(/uploads/a.png)"]) {
		expect(rewriteAddresses('style', style, change)).toBe(style);
	}
	expect(rewriteAddresses('style', "--a: url('/uploads/a.png'); --b: url( /uploads/b.png )", change)).toBe("--a: url('/uploads/a.png?KEY'); --b: url( /uploads/b.png?KEY )");
	expect(rewriteAddresses('srcset', 'https://elsewhere.example/x,/uploads/a.png 1x, /uploads/b.png 2x', change)).toBe('https://elsewhere.example/x,/uploads/a.png 1x, /uploads/b.png?KEY 2x');
});

test('a waiting address loads nothing and still says which file it is', () => {
	const waiting = waitingUrl(`${A}/uploads/a.png`);
	expect([isWaiting(waiting), realUrl(waiting), plainUploadUrl(waiting)]).toEqual([true, `${A}/uploads/a.png`, `${A}/uploads/a.png`]);
	expect(waiting).toContain('/uploads/a.png');
	expect(rewriteAddresses('style', `background: url("${waiting}")`, realUrl)).toBe(`background: url("${A}/uploads/a.png")`);
	expect(isWaiting(`${A}/uploads/a.png`)).toBe(false);
	expect(plainUploadUrl(`${A}/uploads/a.png${SIGNED}&v=2`)).toBe(`${A}/uploads/a.png`);
});

/** A made-up server per address, with a clock the test moves. */
function world() {
	const tokenOf = (user: number) => `h.${btoa(JSON.stringify({ sub: `${user}` }))}.s`;
	const state = {
		now: 1_000_000_000,
		tokens: { [A]: tokenOf(1), [B]: tokenOf(9) } as Record<string, string | null>,
		plain: false, seconds: 12 * HOUR, status: 200, needsRefresh: 0, refreshed: 0,
		probed: [] as string[], answers: [] as number[], slept: [] as number[],
		asked: [] as { server: string; auth: string; names: string[] }[]
	};
	let serial = 0;
	const links = createUploadLinks({
		now: () => state.now,
		probe: async (url) => { state.probed.push(url); return state.answers.shift() ?? 401; },
		sleep: (ms) => { state.slept.push(ms); return ms < 3000 ? Promise.resolve() : new Promise(() => {}); },
		token: (server) => state.tokens[server] ?? null,
		fresh: async () => {},
		refresh: async () => { state.refreshed += 1; return true; },
		fetch: async (url, init) => {
			const { names } = JSON.parse(String(init.body)) as { names: string[] };
			state.asked.push({ server: new URL(url).origin, auth: (init.headers as Record<string, string>).Authorization, names });
			if (state.status !== 200) return new Response('{}', { status: state.status });
			if (state.needsRefresh-- > 0) return Response.json({ needsRefresh: true, links: {} });
			serial += 1;
			return Response.json({
				plainLinksWork: state.plain, linkSeconds: state.seconds, renewBeforeSeconds: state.seconds / 4,
				links: Object.fromEntries(names.map((name) => [name, { url: `/uploads/${encodeURIComponent(name)}?lk=1&le=${serial}&ls=ab`, secondsLeft: state.seconds }]))
			});
		}
	});
	return { state, links, tokenOf };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the links an app holds', () => {
	test('many files, one request; no address to load until the link is there', async () => {
		const { state, links } = world();
		expect(['a.png', 'b.png', 'a.png'].map((name) => links.signedFor(A, `/uploads/${name}`))).toEqual([null, null, null]);
		await settle();
		expect(state.asked.map((ask) => ask.names)).toEqual([['a.png', 'b.png']]);
		expect(links.signedFor(A, '/uploads/a.png')).toBe('/uploads/a.png?lk=1&le=1&ls=ab');
		expect(links.signedFor(A, '/uploads/x/no-file')).toBe('/uploads/x/no-file');
	});

	test('a server that accepts plain addresses is asked once and then left alone', async () => {
		const { state, links } = world();
		state.plain = true;
		links.signedFor(A, '/uploads/a.png');
		await settle();
		for (const name of ['a.png', 'b.png']) expect(links.signedFor(A, `/uploads/${name}`)).toBe(`/uploads/${name}?lk=0`);
		expect(await links.requestSigned(A, '/uploads/c.png')).toBe('/uploads/c.png?lk=0');
		await links.renew(A, ['a.png']);
		expect(state.asked).toHaveLength(1);
		// A file that is simply not there stays an error, after one question.
		expect(await links.resignAfterError(A, '/uploads/a.png?lk=0')).toBeNull();
		expect(await links.resignAfterError(A, '/uploads/a.png?lk=0')).toBeNull();
		expect(state.asked).toHaveLength(2);
		// The owner switched it off and the app missed it: the first refusal tells.
		state.plain = false;
		expect(await links.resignAfterError(A, '/uploads/b.png?lk=0')).toContain('/uploads/b.png?lk=1');
		expect(links.mode(A)).toBe('signed');
	});

	test('a server from before links gets the plain address, and only that server', async () => {
		const { state, links } = world();
		state.status = 404;
		links.signedFor(A, '/uploads/a.png');
		await settle();
		expect(links.signedFor(A, '/uploads/a.png')).toBe('/uploads/a.png');
		state.status = 200;
		links.signedFor(B, '/uploads/a.png');
		await settle();
		expect(links.signedFor(B, '/uploads/a.png')).toContain('lk=1');
		expect(await links.resignAfterError(A, '/uploads/a.png')).toBeNull();
	});

	test('a sign-in from before links is refreshed once', async () => {
		const { state, links } = world();
		state.needsRefresh = 1;
		expect(await links.requestSigned(A, '/uploads/a.png')).toContain('lk=1');
		expect([state.refreshed, state.asked.length]).toEqual([1, 2]);
	});

	test('each link that ran out is replaced once, whoever used it', async () => {
		const { state, links } = world();
		let address = await links.requestSigned(A, '/uploads/film.mp4');
		for (let turn = 0; turn < 3; turn += 1) {
			state.now += 13 * HOUR * 1000;
			const [one, two] = await Promise.all([links.resignAfterError(A, address), links.resignAfterError(A, `${A}${address}`)]);
			expect(one).toBe(two);
			expect(one).not.toBe(address);
			address = one!;
		}
		expect(state.asked).toHaveLength(4);
	});

	test('a file that is refused with a good link is asked for once more, not for ever', async () => {
		const { state, links } = world();
		const first = await links.requestSigned(A, '/uploads/gone.png');
		const second = await links.resignAfterError(A, first);
		expect(second).toContain('lk=1');
		expect(await links.resignAfterError(A, first)).toBe(second);
		expect(state.asked).toHaveLength(2);
	});

	test('"too many requests" is waited out with the same address; a file that is gone is not', async () => {
		const { state, links } = world();
		const link = await links.requestSigned(A, '/uploads/a.png');
		state.answers = [429, 429, 200];
		expect(await links.resignAfterError(A, link)).toBe(link);
		expect(state.probed).toEqual([`${A}${link}`, `${A}${link}`, `${A}${link}`]);
		expect(state.slept.filter((ms) => ms >= 1000 && ms < 3000)).toHaveLength(2);
		for (const gone of [404, 410]) {
			state.answers = [gone];
			expect(await links.resignAfterError(A, link)).toBeNull();
		}
		expect(state.asked).toHaveLength(1);
	});

	test('with plain links on, too many requests at once are waited out too', async () => {
		const { state, links } = world();
		state.plain = true;
		await links.requestSigned(A, '/uploads/a.png');
		state.answers = [429, 200];
		expect(await links.resignAfterError(A, '/uploads/a.png?lk=0')).toBe('/uploads/a.png?lk=0');
	});

	test('what is in the page is renewed in time; a failed request is not repeated at once', async () => {
		const { state, links } = world();
		await links.requestSigned(A, '/uploads/a.png');
		await links.renew(A, ['a.png']);
		expect(state.asked).toHaveLength(1);
		state.now += 10 * HOUR * 1000;
		state.status = 503;
		await links.renew(A, ['a.png']);
		await links.renew(A, ['a.png']);
		expect(state.asked).toHaveLength(2);
		expect(links.signedFor(A, '/uploads/a.png')).toContain('lk=1');
		state.status = 200;
		state.now += 30_000;
		await links.renew(A, ['a.png']);
		expect(links.signedFor(A, '/uploads/a.png')).toContain('le=2');
	});

	test('a shorter setting drops the longer links the app still holds', async () => {
		const { state, links } = world();
		await links.requestSigned(A, '/uploads/a.png');
		state.seconds = HOUR;
		await links.requestSigned(A, '/uploads/b.png');
		expect(links.signedFor(A, '/uploads/a.png')).toBeNull();
		await settle();
		expect(links.signedFor(A, '/uploads/a.png')).toContain('lk=1');
	});

	test('two servers and two accounts never mix', async () => {
		const { state, links, tokenOf } = world();
		await Promise.all([links.requestSigned(A, '/uploads/a.png'), links.requestSigned(B, '/uploads/b.png')]);
		expect(state.asked.map(({ server, auth }) => [server, auth])).toEqual([[A, `Bearer ${tokenOf(1)}`], [B, `Bearer ${tokenOf(9)}`]]);
		links.clear(A);
		expect(links.signedFor(A, '/uploads/a.png')).toBeNull();
		expect(links.signedFor(B, '/uploads/b.png')).toContain('lk=1');
		await settle();
		const mine = links.signedFor(A, '/uploads/a.png');
		state.tokens[A] = tokenOf(2);
		expect(links.signedFor(A, '/uploads/a.png')).not.toBe(mine);
		// Signed out: nothing is asked.
		await settle();
		state.tokens[A] = null;
		const before = state.asked.length;
		expect(links.signedFor(A, '/uploads/z.png')).toBe('/uploads/z.png?lk=0');
		await settle();
		expect(state.asked).toHaveLength(before);
	});

	test('what one person looked at is not asked for as the next one', async () => {
		const { state, links, tokenOf } = world();
		links.signedFor(A, '/uploads/a.png');
		links.clear(A);
		state.tokens[A] = tokenOf(2);
		await settle();
		expect(state.asked).toEqual([]);
		// The next person starts with nothing, and gets their own answer.
		expect(links.mode(A)).toBe('unknown');
		expect(await links.requestSigned(A, '/uploads/b.png')).toContain('/uploads/b.png?lk=1');
		expect(state.asked.map(({ auth, names }) => [auth, names])).toEqual([[`Bearer ${tokenOf(2)}`, ['b.png']]]);
	});
});

describe('loading bytes', () => {
	const answers = (...statuses: number[]) => {
		const seen: string[] = [];
		return { seen, fetch: (async (url: string) => { seen.push(url); return new Response('x', { status: statuses.shift() ?? 200 }); }) as unknown as typeof fetch };
	};
	const sign = async (url: string) => `${url}?lk=1&le=1`;
	const replace = async (url: string) => url.replace('le=1', 'le=2');

	test('one new link after a refusal, then the refusal stands', async () => {
		const good = answers(401, 200);
		expect((await fetchUpload(`${A}/uploads/a.bin`, undefined, { ...good, sign, replace })).status).toBe(200);
		expect(good.seen).toEqual([`${A}/uploads/a.bin?lk=1&le=1`, `${A}/uploads/a.bin?lk=1&le=2`]);
		const bad = answers(401, 401);
		expect((await fetchUpload(`${A}/uploads/a.bin`, undefined, { ...bad, sign, replace })).status).toBe(401);
		expect(bad.seen).toHaveLength(2);
		const gone = answers(410);
		expect((await fetchUpload(`${A}/uploads/a.bin`, undefined, { ...gone, sign, replace })).status).toBe(410);
		expect(gone.seen).toHaveLength(1);
	});

	test('a booster is asked by the plain path', () => {
		expect(boosterPath(plainUploadUrl(`${A}/uploads/a.bin${SIGNED}`), A)).toBe('/uploads/a.bin');
	});
});

test('a player goes on where it was', () => {
	expect(planResume({ currentTime: 125.4, paused: false, ended: false })).toEqual({ currentTime: 125.4, play: true });
	expect(planResume({ currentTime: 125.4, paused: true, ended: false })).toEqual({ currentTime: 125.4, play: false });
	expect(planResume({ currentTime: 3, paused: true, ended: false, wantsToPlay: true })).toEqual({ currentTime: 3, play: true });
	expect(planResume({ currentTime: Number.NaN, paused: false, ended: true })).toEqual({ currentTime: 0, play: false });
});
