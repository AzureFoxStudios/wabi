import { afterEach, beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { talkIn, type Talk, type Written } from './talk';

/** A server that knows a message it gets a second time, as the real one does (message_repeats.rs). */
function room() {
	const written: Written[] = [], names = new Map<string, Written>();
	let clock = 1000;
	const write = (user_id: string, content: string, more: Partial<Written> = {}): Written => {
		const message = { id: `m${written.length + 1}`, user_id, username: user_id === '7' ? 'Mia' : 'Ben', content, created_at: clock++, ...more };
		written.push(message);
		return message;
	};
	/** What the line does with a request: nothing, lose it, or lose the answer. */
	let line: (path: string, method: string) => 'lost' | 'answer lost' | Response | undefined = () => undefined;
	const ask = async (path: string, method = 'GET', body?: unknown): Promise<Response> => {
		const trouble = line(path, method);
		if (trouble instanceof Response) return trouble;
		if (trouble === 'lost') throw new TypeError('offline');
		let answer: Response;
		if (method === 'POST') {
			const { content, client_message_id: name } = body as { content: string; client_message_id: string };
			if (!names.has(name)) names.set(name, write('7', content));
			answer = Response.json(names.get(name));
		} else {
			const url = new URL(path, 'http://home/'), after = url.searchParams.get('after'), from = after ? written.findIndex(({ id }) => id === after) : -1;
			if (after && from < 0) return Response.json({ error: 'gone' }, { status: 404 });
			const limit = Number(url.searchParams.get('limit'));
			answer = Response.json({ messages: after ? written.slice(from + 1, from + 1 + limit) : written.slice(-limit) });
		}
		if (trouble === 'answer lost') throw new TypeError('offline');
		return answer;
	};
	return { written, write, ask, on: (trouble: typeof line) => { line = trouble; } };
}

let server: ReturnType<typeof room>, talk: Talk, count = 0;
beforeEach(() => { server = room(); count = 0; talk = talkIn('general', { id: '7', name: 'Mia' }, server.ask, { wait: async () => {}, now: () => 5000 + count, name: () => `n${++count}` }); });
afterEach(() => talk.stop());
const words = () => get(talk.lines).map(({ text, waiting }) => waiting ? `${text}…` : text);
const there = () => server.written.map(({ content }) => content);

test('the last thirty messages, and after that only what is new', async () => {
	for (let at = 1; at <= 40; at++) server.write('1', `old ${at}`);
	const asked: string[] = [];
	server.on((path) => { asked.push(path); return undefined; });
	await talk.look();
	expect(words()).toHaveLength(30);
	expect(words()[0]).toBe('old 11');
	server.write('1', 'new');
	await talk.look();
	await talk.look();
	expect(words()).toHaveLength(31);
	expect(asked[1]).toBe('messages/general?limit=100&after=m40');
});

test('when the message it goes on from was deleted, it reads the room again, and nothing stands there twice', async () => {
	server.write('1', 'one'); server.write('1', 'two');
	await talk.look();
	server.written.pop();
	server.write('1', 'three', { id: 'm9' });
	await talk.look();
	expect(words()).toEqual(['one', 'two', 'three']);
});

test('what is sent stands there at once, in the order it was written', async () => {
	talk.send('hello'); talk.send('hello'); talk.send('again');
	expect(words()).toEqual(['hello…', 'hello…', 'again…']);
	expect(talk.busy()).toBe(true);
	await talk.settled();
	await talk.look();
	expect(words()).toEqual(['hello', 'hello', 'again']);
	expect(there()).toEqual(['hello', 'hello', 'again']);
	expect(talk.shown()).toEqual(['m1', 'm2', 'm3']);
});

test('an answer that gets lost: once in the room, once on the screen', async () => {
	let lose = 3;
	server.on((_, method) => method === 'POST' && lose-- > 0 ? 'answer lost' : undefined);
	talk.send('hello');
	await talk.settled();
	await talk.look();
	expect(there()).toEqual(['hello']);
	expect(words()).toEqual(['hello']);
});

test('one that was seen in the room before its answer was given up stays as it is', async () => {
	let giveUp = () => {};
	server.on(() => undefined);
	const slow = talkIn('general', { id: '7', name: 'Mia' }, async (path, method, body) => {
		const answer = await server.ask(path, method, body);
		if (method === 'POST') await new Promise<void>((_, reject) => { giveUp = () => reject(new TypeError('too late')); });
		return answer;
	}, { wait: async () => {}, name: () => 'one' });
	slow.send('hello');
	await new Promise((resolve) => setTimeout(resolve));
	await slow.look();
	const seen: unknown[] = [];
	slow.lines.subscribe((lines) => seen.push(lines.map(({ waiting }) => waiting)));
	giveUp();
	await slow.settled();
	expect(seen.flat()).toEqual([undefined]);
	expect(there()).toEqual(['hello']);
	slow.stop();
});

test('no signal at all for a while, and then a gateway that answers in the place of the server', async () => {
	let tries = 0;
	server.on(() => ++tries < 8 ? 'lost' : tries < 12 ? new Response('<html>', { status: 502 }) : tries === 12 ? new Response('<html>Sign in to the Wi-Fi</html>') : undefined);
	talk.send('hello');
	await talk.settled();
	expect(there()).toEqual(['hello']);
	expect(words()).toEqual(['hello']);
});

test('on any line that loses half of everything, each message is there exactly once and in order', async () => {
	for (let round = 0; round < 60; round++) {
		server = room();
		let seed = round * 7919 + 1;
		const chance = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
		server.on(() => { const fate = chance(); return fate < 0.25 ? 'lost' : fate < 0.5 ? 'answer lost' : fate < 0.55 ? new Response('', { status: 503 }) : undefined; });
		const one = talkIn('general', { id: '7', name: 'Mia' }, server.ask, { wait: async () => {}, name: () => `r${round}-${++count}` });
		const said = ['a', 'a', 'b', 'a', 'c'];
		for (const text of said) { one.send(text); if (chance() < 0.5) void one.look().catch(() => {}); }
		await one.settled();
		server.on(() => undefined);
		await one.look();
		expect(there()).toEqual(said);
		expect(get(one.lines).map(({ text }) => text)).toEqual(said);
		one.stop();
	}
});

test('a message the server does not take comes back to be changed, and the next ones still go', async () => {
	let first = true;
	server.on((_, method) => method === 'POST' && first ? (first = false, Response.json({ error: 'Too long' }, { status: 400 })) : undefined);
	talk.send('much too long'); talk.send('short');
	await talk.settled();
	expect(get(talk.refused)).toEqual({ text: 'much too long', reason: 'Too long' });
	expect(words()).toEqual(['short']);
	talk.takenBack();
	expect(get(talk.refused)).toBeNull();
});

test('a server that breaks on a message gives the words back after a while, and a page in place of an answer does too', async () => {
	let posts = 0;
	server.on((_, method) => method === 'POST' ? (posts++, new Response('<html>', { status: 500 })) : undefined);
	talk.send('hello');
	await talk.settled();
	expect(posts).toBe(6);
	expect(get(talk.refused)).toEqual({ text: 'hello', reason: '500' });
	talk.takenBack();
	server.on((_, method) => method === 'POST' ? new Response('<html>No</html>', { status: 403 }) : undefined);
	talk.send('and now?');
	await talk.settled();
	expect(get(talk.refused)).toEqual({ text: 'and now?', reason: '403' });
	expect(words()).toEqual([]);
});

test('what this page cannot show is never shown as something else', async () => {
	server.write('1', 'v1.ciphertext', { encrypted: true });
	server.write('1', 'the butler did it', { is_spoiler: true });
	server.write('1', 'it was ||the butler||');
	server.write('1', '', { files: [{}] });
	server.write('1', 'look', { files: [{}] });
	await talk.look();
	expect(get(talk.lines).map(({ text, instead }) => [text, instead])).toEqual([['', 'encrypted'], ['', 'spoiler'], ['', 'spoiler'], ['', 'file'], ['look', 'file']]);
});

test('nothing it holds is written to the device', async () => {
	const source = await Promise.all(['talk.ts', 'open.ts', 'appSide.ts', 'FirstRoom.svelte'].map((file) => Bun.file(new URL(file, import.meta.url)).text()));
	expect(source.join('\n')).not.toMatch(/localStorage|sessionStorage|indexedDB|caches\./);
});
