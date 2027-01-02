import { afterEach, beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { talkIn, type Outbox, type Talk, type Written } from './talk';

/** A server that knows a message it gets a second time, as the real one does (message_repeats.rs), and says so. */
function room(knows_repeats: string | undefined = 'run 1') {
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
			answer = Response.json({ messages: after ? written.slice(from + 1, from + 1 + limit) : written.slice(-limit), knows_repeats });
		}
		if (trouble === 'answer lost') throw new TypeError('offline');
		return answer;
	};
	return { written, write, ask, on: (trouble: typeof line) => { line = trouble; } };
}

/** What stands in the app's outbox, by name: its words, and what the server had said about repeats. */
const kept = new Map<string, [string, string?]>();
const outbox: Outbox = { waits: async (name, text) => { kept.set(name, [text]); }, note: async (name, text, knows) => { kept.set(name, [text, knows]); }, there: async (name) => { kept.delete(name); }, back: async (name) => { kept.delete(name); } };
let server: ReturnType<typeof room>, talk: Talk, count = 0;
beforeEach(() => { kept.clear(); server = room(); count = 0; talk = talkIn('general', { id: '7', name: 'Mia' }, server.ask, outbox, { wait: async () => {}, now: () => 5000 + count, name: () => `n${++count}` }); });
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

test('one that is read in the room before its own answer comes is never shown twice', async () => {
	let posts = 0, giveUp = () => {};
	const slow = talkIn('general', { id: '7', name: 'Mia' }, async (path, method, body) => {
		const answer = await server.ask(path, method, body);
		if (method === 'POST' && ++posts === 1) await new Promise<void>((_, reject) => { giveUp = () => reject(new TypeError('too late')); });
		return answer;
	}, outbox, { wait: async () => {}, name: () => 'one' });
	slow.send('hello');
	await new Promise((resolve) => setTimeout(resolve));
	const seen: number[] = [];
	slow.lines.subscribe((lines) => seen.push(lines.length));
	await slow.look();
	giveUp();
	await slow.settled();
	await slow.look();
	expect(new Set(seen)).toEqual(new Set([1]));
	expect(get(slow.lines).map(({ text, waiting }) => [text, waiting])).toEqual([['hello', undefined]]);
	expect(there()).toEqual(['hello']);
	expect(posts).toBe(2);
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
		const one = talkIn('general', { id: '7', name: 'Mia' }, server.ask, outbox, { wait: async () => {}, name: () => `r${round}-${++count}` });
		const said = ['a', 'a', 'b', 'a', 'c'];
		for (const text of said) { one.send(text); if (chance() < 0.5) void one.look().catch(() => {}); }
		await one.settled();
		server.on(() => undefined);
		await one.look();
		expect(there()).toEqual(said);
		expect(get(one.lines).map(({ text }) => text)).toEqual(said);
		expect(kept.size).toBe(0);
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
	expect(kept.size).toBe(0); // they are in the field again, and not in the app's list as well
	talk.takenBack();
	expect(get(talk.refused)).toBeNull();
});

test('a server that breaks on a message is asked six times, then the app is to find out, and a page in place of a no gives the words back', async () => {
	let posts = 0;
	server.on((_, method) => method === 'POST' ? (posts++, new Response('<html>', { status: 500 })) : undefined);
	talk.send('hello');
	await talk.settled();
	expect(posts).toBe(6);
	expect(get(talk.refused)).toBeNull();
	expect(get(talk.lines).map(({ text, waiting }) => [text, waiting])).toEqual([['hello', 'unsure']]);
	expect([...kept.values()]).toEqual([['hello', 'run 1']]);
	server.on((_, method) => method === 'POST' ? new Response('<html>No</html>', { status: 403 }) : undefined);
	talk.send('and now?');
	await talk.settled();
	expect(get(talk.refused)).toEqual({ text: 'and now?', reason: '403' });
	expect(words()).toEqual(['hello…']);
});

test('to a server that does not say that it knows repeats, a message goes once, whatever becomes of the answer', async () => {
	for (const arrives of [true, false]) {
		kept.clear();
		server = room('');
		let posts = 0;
		server.on((_, method) => method === 'POST' ? (posts++, arrives ? 'answer lost' : 'lost') : undefined);
		const one = talkIn('general', { id: '7', name: 'Mia' }, server.ask, outbox, { wait: async () => {} });
		one.send('hello');
		await one.settled();
		expect(posts).toBe(1);
		expect(get(one.lines).map(({ waiting }) => waiting)).toEqual(['unsure']);
		expect([...kept.values()]).toEqual([['hello', undefined]]); // without the word the app does not send it again either
		// The same words in the room may come from another tab. So both are shown, and it stays with the app.
		await one.look();
		expect(get(one.lines).map(({ text, waiting }) => [text, waiting])).toEqual([...(arrives ? [['hello', undefined]] : []), ['hello', 'unsure']] as never);
		expect(kept.size).toBe(1);
		one.stop();
	}
});

test('the same words twice, and only the second arrived: the first is not taken for it and stays with the app', async () => {
	for (const word of ['run 1', '']) {
		kept.clear();
		server = room(word);
		let posts = 0, answer = () => {};
		const one = talkIn('general', { id: '7', name: 'Mia' }, async (path, method, body) => {
			if (method !== 'POST') return server.ask(path, method, body);
			if (++posts <= (word ? 6 : 1)) { if (word) return new Response('', { status: 500 }); throw new TypeError('offline'); }
			const said = await server.ask(path, method, body);
			await new Promise<void>((go) => { answer = go; }); // it is in the room, and its answer is still on the way
			return said;
		}, outbox, { wait: async () => {}, name: () => `same ${++count}` });
		one.send('hello');
		await one.settled();
		const [first] = kept.keys();
		one.send('hello');
		await new Promise((resolve) => setTimeout(resolve));
		await one.look();
		expect([...kept.keys()]).toContain(first);
		answer();
		await one.settled();
		await one.look();
		expect(there()).toEqual(['hello']);
		expect([...kept.keys()]).toEqual([first]);
		expect(get(one.lines).map(({ text, waiting }) => [text, waiting])).toEqual([['hello', undefined], ['hello', 'unsure']]);
		one.stop();
	}
});

test('the same words from another tab are not taken for what was lost here: it goes again until its own answer comes', async () => {
	let posts = 0, goOn = () => {};
	server.on((_, method) => method === 'POST' && ++posts === 1 ? 'lost' : undefined);
	const one = talkIn('general', { id: '7', name: 'Mia' }, server.ask, outbox, { wait: () => new Promise<void>((go) => { goOn = go; }), name: () => `tab ${++count}` });
	one.send('hello');
	await new Promise((resolve) => setTimeout(resolve));
	server.write('7', 'hello');
	await one.look();
	expect(kept.size).toBe(1);
	expect(get(one.lines).map(({ text, waiting }) => [text, waiting])).toEqual([['hello', 'again']]);
	goOn();
	await one.settled();
	expect(posts).toBe(2);
	expect(there()).toEqual(['hello', 'hello']);
	await one.look();
	expect(get(one.lines).map(({ text, waiting }) => [text, waiting])).toEqual([['hello', undefined], ['hello', undefined]]);
	expect(kept.size).toBe(0);
	one.stop();
});

test('it is written down before it leaves, and nothing leaves before the server has said what it knows', async () => {
	const order: string[] = [];
	server.on((_, method) => { order.push(method === 'POST' ? `sent, ${kept.size} kept` : 'read'); return order.length === 1 ? 'lost' : undefined; });
	talk.send('hello');
	await talk.settled();
	expect(order).toEqual(['read', 'read', 'sent, 1 kept']);
	expect(kept.size).toBe(0);
});

test('all that was written stands in the outbox at once, also while nobody has answered anything yet', async () => {
	server.on(() => 'lost');
	const one = talkIn('general', { id: '7', name: 'Mia' }, server.ask, outbox, { wait: () => new Promise(() => {}), name: () => `early ${++count}` });
	one.send('hello'); one.send('is this thing on?');
	await new Promise((resolve) => setTimeout(resolve));
	expect([...kept.values()]).toEqual([['hello'], ['is this thing on?']]);
	expect(there()).toEqual([]);
	one.stop();
});

test('where nobody may read, a message still goes', async () => {
	server.on((_, method) => method === 'GET' ? Response.json({ error: 'no' }, { status: 403 }) : undefined);
	talk.send('hello');
	await talk.settled();
	expect(there()).toEqual(['hello']);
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

test('nothing but the outbox writes to the device, and that holds what was sent, not what is only typed or read', async () => {
	const source = await Promise.all(['talk.ts', 'open.ts', 'appSide.ts', 'FirstRoom.svelte', 'outbox.ts'].map((file) => Bun.file(new URL(file, import.meta.url)).text()));
	expect(source.join('\n')).not.toMatch(/localStorage|sessionStorage|indexedDB|caches\./);
	server.write('1', 'old');
	await talk.look();
	expect(kept.size).toBe(0);
});
