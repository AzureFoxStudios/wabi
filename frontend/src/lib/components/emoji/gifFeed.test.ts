import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { get } from 'svelte/store';
import { createGifFeed, type GifClient } from './gifFeed';

// The GIF search on a slow line: every answer waits until the test gives it.
function later<T>() {
	let give!: (value: T) => void;
	let fail!: (reason: unknown) => void;
	const promise = new Promise<T>((yes, no) => { give = yes; fail = no; });
	return { promise, give, fail };
}
const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };
const typingPause = async () => { jest.advanceTimersByTime(300); await settle(); };

/** `asked` is what reached the service; '' stands for the GIFs of the day. */
function service() {
	const asked: string[] = [];
	const open = new Map<string, ReturnType<typeof later<{ data: any[] }>>>();
	const ask = (words: string) => {
		asked.push(words);
		open.set(words, later<{ data: any[] }>());
		return open.get(words)!.promise;
	};
	return {
		asked,
		client: { trending: () => ask(''), search: (words) => ask(words) } as GifClient,
		answer: async (words: string) => { open.get(words)!.give({ data: [{ id: `gif of ${words || 'the day'}` }] }); await settle(); },
		refuse: async (words: string) => { open.get(words)!.fail(new Error('offline')); await settle(); }
	};
}
const shown = (feed: ReturnType<typeof createGifFeed>) => [get(feed).state, ...get(feed).gifs.map((gif) => gif.id)];

const { error } = console;
beforeEach(() => { jest.useFakeTimers(); console.error = () => {}; });
afterEach(() => { jest.useRealTimers(); console.error = error; });

test('words typed while the program is still loading are asked once it is there', async () => {
	const program = later<GifClient>();
	const giphy = service();
	const feed = createGifFeed(() => program.promise);
	void feed.ask('');
	feed.typed('cat');
	await typingPause();
	program.give(giphy.client);
	await settle();
	expect(giphy.asked).toEqual(['cat']);
	await giphy.answer('cat');
	expect(shown(feed)).toEqual(['ready', 'gif of cat']);
});

test('after a failed search the next one shows its GIFs', async () => {
	const giphy = service();
	const feed = createGifFeed(async () => giphy.client);
	void feed.ask('dog');
	await settle();
	await giphy.refuse('dog');
	expect(shown(feed)).toEqual(['error']);
	void feed.ask('cat');
	await settle();
	await giphy.answer('cat');
	expect(shown(feed)).toEqual(['ready', 'gif of cat']);
});

test('it says that it is loading: the program, and a new question after a failed one', async () => {
	const giphy = service();
	const feed = createGifFeed(async () => giphy.client);
	void feed.ask('dog');
	const first = shown(feed);
	await settle();
	await giphy.refuse('dog');
	void feed.ask('cat');
	expect([first, shown(feed)]).toEqual([['loading'], ['loading']]);
});

test('an answer that comes late never replaces a newer one, and neither does a late failure', async () => {
	for (const comesLate of ['answer', 'refuse'] as const) {
		const giphy = service();
		const feed = createGifFeed(async () => giphy.client);
		void feed.ask('ca');
		await settle();
		void feed.ask('cat');
		await settle();
		await giphy.answer('cat');
		await giphy[comesLate]('ca');
		expect(shown(feed)).toEqual(['ready', 'gif of cat']);
	}
});

test('a program that did not load is fetched again for the next question', async () => {
	const giphy = service();
	let tries = 0;
	const feed = createGifFeed(async () => {
		tries += 1;
		if (tries === 1) throw new Error('offline');
		return giphy.client;
	});
	await feed.ask('');
	expect(shown(feed)).toEqual(['error']);
	void feed.ask('cat');
	await settle();
	await giphy.answer('cat');
	expect([tries, ...shown(feed)]).toEqual([2, 'ready', 'gif of cat']);
});

test('once the picker is closed nothing more is asked', async () => {
	const giphy = service();
	const feed = createGifFeed(async () => giphy.client);
	feed.typed('cat');
	feed.stop();
	await typingPause();
	expect(giphy.asked).toEqual([]);
});
