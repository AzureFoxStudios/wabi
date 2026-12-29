import { describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { callsAi, createAiSeen, parseAiSeen, PATIENCE_MS, placeOf, SHOWN_MS } from './aiSeen';

function world() {
	let clock = 1_000;
	let timers: { at: number; run: () => void }[] = [];
	const seen = createAiSeen({
		now: () => clock,
		later: (run, ms) => { const timer = { at: clock + ms, run }; timers.push(timer); return timer; },
		cancel: (timer) => { timers = timers.filter((other) => other !== timer); }
	});
	return {
		seen,
		pass(ms: number) {
			const until = clock + ms;
			for (;;) {
				const next = timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
				if (!next) break;
				timers = timers.filter((timer) => timer !== next);
				clock = next.at;
				next.run();
			}
			clock = until;
		},
		at: (place: string) => (get(seen.notes)[place] ?? []).map((note) => `${note.name} ${note.kind}`),
		timers: () => timers.length
	};
}
const word = (seen: string, more = {}) => ({ channelId: 'ch', threadId: null, messageId: 'm1', userId: 7, username: 'codex', seen, ...more });
const codex = [{ id: 7, name: 'codex' }];

describe('what an AI did with a message', () => {
	test('reading, then nothing to add, then the line goes', () => {
		const w = world();
		w.seen.seen(word('reading'));
		expect(w.at('ch')).toEqual(['codex reading']);
		w.pass(20_000);
		w.seen.seen(word('nothing'));
		expect(w.at('ch')).toEqual(['codex nothing']);
		w.pass(SHOWN_MS.nothing);
		expect(w.at('ch')).toEqual([]);
	});

	test('its answer takes the line away, and only its own', () => {
		const w = world();
		w.seen.seen(word('reading'));
		w.seen.seen(word('reading', { userId: 8, username: 'claude' }));
		w.seen.wrote('ch', 7);
		expect(w.at('ch')).toEqual(['claude reading']);
	});

	test('a newer look keeps the line longer than the first one would', () => {
		const w = world();
		w.seen.seen(word('reading'));
		w.pass(SHOWN_MS.reading - 1_000);
		w.seen.seen(word('reading', { messageId: 'm2' }));
		w.pass(2_000);
		expect(w.at('ch')).toEqual(['codex reading']);
		w.pass(SHOWN_MS.reading);
		expect(w.at('ch')).toEqual([]);
	});

	test('a thread and its room are two places', () => {
		const w = world();
		w.seen.seen(word('reading', { threadId: 't1' }));
		expect(w.at('ch')).toEqual([]);
		expect(w.at(placeOf('ch', 't1'))).toEqual(['codex reading']);
	});

	test('a called AI that gives no sign is named after a while, until it does', () => {
		const w = world();
		w.seen.waitFor('ch', 'm1', PATIENCE_MS.chat, () => codex);
		w.pass(PATIENCE_MS.chat - 1);
		expect(w.at('ch')).toEqual([]);
		w.pass(1);
		expect(w.at('ch')).toEqual(['codex silent']);
		w.seen.seen(word('reading'));
		expect(w.at('ch')).toEqual(['codex reading']);
	});

	test('an AI that looked, declined or answered in time is not called silent', () => {
		for (const sign of [(w: ReturnType<typeof world>) => w.seen.seen(word('nothing')), (w: ReturnType<typeof world>) => w.seen.wrote('ch', 7)]) {
			const w = world();
			w.seen.waitFor('ch', 'm1', PATIENCE_MS.chat, () => codex);
			w.pass(10_000);
			sign(w);
			w.pass(PATIENCE_MS.chat);
			expect(w.at('ch')).toEqual([]);
		}
	});

	test('a sign of life before the message does not count', () => {
		const w = world();
		w.seen.wrote('ch', 7);
		w.pass(5_000);
		w.seen.waitFor('ch', 'm1', PATIENCE_MS.chat, () => codex);
		w.pass(PATIENCE_MS.chat);
		expect(w.at('ch')).toEqual(['codex silent']);
	});

	test('nothing goes along to another server', () => {
		const w = world();
		w.seen.seen(word('reading'));
		w.seen.waitFor('ch', 'm1', PATIENCE_MS.chat, () => codex);
		w.seen.clear();
		expect(w.at('ch')).toEqual([]);
		expect(w.timers()).toBe(0);
	});

	test('anything else on the wire is left alone', () => {
		for (const odd of [null, 'x', {}, word('sleeping'), word('reading', { userId: '7' }), word('reading', { channelId: 3 })]) expect(parseAiSeen(odd)).toBeNull();
	});
});

test('an AI is called by its whole name, as the server reads it', () => {
	for (const text of ['@hermes-bot summarize this', 'hey @Hermes-Bot, please', 'thanks @hermes-bot.', '(@hermes-bot)']) expect(callsAi(text, 'hermes-bot')).toBe(true);
	for (const text of ['@hermes-bot2 do it', '@hermes-bot.evil do it', 'mail me at x@hermes-bot', '@@hermes-bot', 'hermes-bot']) expect(callsAi(text, 'hermes-bot')).toBe(false);
	expect(callsAi('@', '')).toBe(false);
	expect(callsAi('@a+b', 'a+b')).toBe(true);
});
