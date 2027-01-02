/**
 * The room a new person can read and write in while the app is still on its way: thirty messages and a
 * field, over plain requests. The live connection and everything else come with the app.
 *
 * Nothing may be lost and nothing may be there twice, also on a line that swallows answers. So each message
 * has a name of its own (`client_message_id`) that stays the same however often it is sent, and it goes out
 * again by itself only to a server that says it knows it then (`knows_repeats`). Until the server has answered
 * it stands in the app's own outbox (outbox.ts): when the page closes in the middle, the app goes on with it.
 */
import { writable, type Readable } from 'svelte/store';

/** As `GET /api/messages/{room}` gives it. */
export interface Written {
	id: string; user_id: string; username: string; content: string; created_at: number;
	encrypted?: boolean; is_spoiler?: boolean; files?: unknown[]; gif_url?: string | null; emoji_url?: string | null;
}
export interface Line {
	key: string; id?: string; name: string; mine: boolean; at: number; text: string;
	/** What stands in place of words this page can't show. */
	instead?: 'encrypted' | 'spoiler' | 'file';
	/** Not answered yet, and whether that takes longer than it should, or is left to the app to find out. */
	waiting?: 'sending' | 'again' | 'unsure';
}
/** Where a message stands until the server has answered (outbox.ts). None of these fails. */
export interface Outbox {
	/** It leaves now. `knows`: what the server said about messages that come twice. */
	note(name: string, text: string, knows?: string): Promise<void>;
	/** The server has it, and calls it that. */
	there(name: string, id: string, at: number): Promise<void>;
	/** The server does not take it. Its words go back to whoever wrote them. */
	back(name: string): Promise<void>;
}
/** What a person gets back to change or send again, and the server's reason. */
export interface Refused { text: string; reason: string }
type Ask = (path: string, method?: string, body?: unknown) => Promise<Response>;

const PAGE = 30;
/** As often in a row the server may say that something broke there. Then it is left to the app. */
const BROKEN = 6;
/** What the app hides until somebody taps it (markdown.ts). */
const HIDDEN = /\|\|.+?\|\|/;
const pause = (ms: number) => new Promise<void>((resolve) => {
	const go = () => { clearTimeout(timer); removeEventListener('online', go); resolve(); };
	const timer = setTimeout(go, ms);
	addEventListener('online', go);
});

export interface Talk {
	lines: Readable<Line[]>;
	/** Has the room been read once? */
	read: Readable<boolean>;
	refused: Readable<Refused | null>;
	send(text: string): void;
	/** The refused words are in the field again. */
	takenBack(): void;
	look(): Promise<void>;
	/** Resolves when nothing is on its way. */
	settled(): Promise<void>;
	busy(): boolean;
	/** The ids of everything shown, for whoever shows the same room next. */
	shown(): string[];
	stop(): void;
}

/** A plain no of the server: asking again changes nothing. */
const isNo = (status?: number) => status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;

export function talkIn(room: string, me: { id: string; name: string }, ask: Ask, outbox: Outbox, { wait = pause, now = () => Date.now(), name = () => `optimistic:${crypto.getRandomValues(new Uint32Array(4)).join('-')}` } = {}): Talk {
	const lines = writable<Line[]>([]), read = writable(false), refused = writable<Refused | null>(null);
	let here: Line[] = [], stopped = false;
	/** The newest message the server has told of: the next question begins there. */
	let last: string | undefined;
	/** What the server says about messages that come twice. Nothing before it was asked, '' when it does not say. */
	let knows: string | undefined;
	const queue: Line[] = [];
	/** Left for the server at least once: it may be in the room already. */
	const tried = new Set<Line>();
	let sending: Promise<void> | null = null, looking: Promise<void> | null = null;

	const show = () => {
		// What is on its way stands at the end, as it does in the app.
		here.sort((a, b) => Number(!a.id) - Number(!b.id) || a.at - b.at);
		lines.set([...here]);
	};
	/** `ours`: it is one that was sent from here, if its words say so. */
	function take(message: Written, ours: boolean): void {
		last = message.id;
		if (here.some(({ id }) => id === message.id)) return;
		const mine = String(message.user_id) === me.id;
		// The answer got lost and the message did not: it is this one.
		const sent = ours && [...tried].find((line) => !line.id && line.text === message.content);
		if (sent) return void arrived(sent, message.id, message.created_at);
		const hidden = message.is_spoiler || (!mine && HIDDEN.test(message.content));
		const file = Boolean(message.files?.length || message.gif_url || message.emoji_url);
		here.push({
			key: message.id, id: message.id, name: message.username, mine, at: message.created_at,
			text: message.encrypted || hidden ? '' : message.content,
			instead: message.encrypted ? 'encrypted' : hidden ? 'spoiler' : file ? 'file' : undefined
		});
	}
	function arrived(line: Line, id: string, at: number): void {
		if (line.id) return;
		// Read before its own answer was here.
		if (here.some((one) => one.id === id)) here = here.filter((one) => one !== line);
		Object.assign(line, { id, at, waiting: undefined });
		tried.delete(line);
		void outbox.there(line.key, id, at);
	}

	async function readOn(): Promise<void> {
		let answer = await ask(`messages/${encodeURIComponent(room)}?limit=${last ? 100 : PAGE}${last ? `&after=${encodeURIComponent(last)}` : ''}`);
		// The one it went on from is gone.
		if (answer.status === 404 && last) { last = undefined; answer = await ask(`messages/${encodeURIComponent(room)}?limit=${PAGE}`); }
		if (!answer.ok) throw Object.assign(new Error(`messages: ${answer.status}`), { status: answer.status });
		const { messages, knows_repeats } = await answer.json() as { messages: Written[]; knows_repeats?: string };
		knows = knows_repeats || '';
		// Somebody may send the same words twice, and only one of them is here: nothing says which. Then none
		// counts as arrived. Each finds out by its own answer, and one that waits for the app stays in the outbox.
		const isNew = messages.filter(({ id, user_id }) => String(user_id) === me.id && !here.some((line) => line.id === id));
		const waiting = [...tried].filter((line) => !line.id);
		const ours = new Set(isNew.filter(({ content }) => isNew.filter((one) => one.content === content).length === waiting.filter((line) => line.text === content).length));
		for (const message of [...messages].sort((a, b) => a.created_at - b.created_at)) take(message, ours.has(message));
		show();
		read.set(true);
	}
	const look = () => (looking ??= readOn().finally(() => { looking = null; }));

	async function deliver(line: Line): Promise<void> {
		// Whether it may go a second time stands beside the messages. Where nobody may read them it goes once.
		for (let tries = 1; knows === undefined && !stopped; tries++) {
			await look().catch((cause: { status?: number }) => { if (isNo(cause.status)) knows ??= ''; });
			if (knows === undefined) await wait(Math.min(1000 * 2 ** tries, 15_000));
		}
		for (let tries = 0, broken = 0; !stopped; tries++) {
			if (tries) {
				if (line.id) return; // read in the room before its own answer came or was given up
				// The app finds out what became of it, and says so.
				if (!knows || broken >= BROKEN) { line.waiting = 'unsure'; return show(); }
				line.waiting = 'again';
				show();
				await wait(Math.min(1000 * 2 ** tries, 15_000));
				await looking?.catch(() => {});
				if (line.id) return;
			} else await outbox.note(line.key, line.text, knows || undefined);
			tried.add(line);
			let status: number, body: { id?: string; created_at?: number; error?: string } | null;
			try {
				const answer = await ask('messages', 'POST', { channel_id: room, content: line.text, client_message_id: line.key });
				status = answer.status;
				const said = await answer.text(); // it may break off here
				try { body = JSON.parse(said); } catch { body = null; }
			} catch { broken = 0; continue; }
			if (line.id) return;
			if (status >= 200 && status < 300 && body?.id) { arrived(line, body.id, body.created_at ?? line.at); return show(); }
			// Something in between answered, or the server was too busy: it may have arrived all the same.
			broken = status >= 500 ? broken + 1 : 0;
			if (!isNo(status)) continue;
			tried.delete(line);
			here = here.filter((other) => other !== line);
			await outbox.back(line.key);
			refused.update((before) => ({ text: before ? `${before.text}\n${line.text}` : line.text, reason: body?.error ?? String(status) }));
			return show();
		}
	}
	/** One after the other, so that they stand in the order they were written in. */
	async function empty(): Promise<void> {
		for (let one; !stopped && (one = queue[0]); ) { await deliver(one); queue.shift(); }
	}

	return {
		lines, read, refused, look,
		send(text) {
			const line: Line = { key: name(), name: me.name, mine: true, at: now(), text, waiting: 'sending' };
			here.push(line);
			queue.push(line);
			show();
			sending ??= empty().finally(() => { sending = null; });
		},
		takenBack: () => refused.set(null),
		async settled() { while (sending) await sending; },
		busy: () => sending !== null,
		shown: () => here.flatMap(({ id }) => id ?? []),
		stop() { stopped = true; }
	};
}
