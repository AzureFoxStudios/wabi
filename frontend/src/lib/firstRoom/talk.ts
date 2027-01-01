/**
 * The room a new person can read and write in while the app is still on its way: thirty messages and a
 * field, over plain requests. The live connection, the outbox and everything else come with the app.
 *
 * Nothing may be lost and nothing may be there twice, also on a line that swallows answers. So each message
 * has a name of its own (`client_message_id`) that stays the same however often it is sent: the server
 * knows it again. Before it goes out a second time, this looks whether it is there already.
 *
 * All of it lives in memory only. A room that keeps nothing must not leave anything on the device.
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
	/** Not answered yet, and whether that takes longer than it should. */
	waiting?: 'sending' | 'again';
}
/** What a person gets back to change or send again, and the server's reason. */
export interface Refused { text: string; reason: string }
type Ask = (path: string, method?: string, body?: unknown) => Promise<Response>;

const PAGE = 30;
/** As often in a row the server may say that something broke there. Then the words go back to the field. */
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

export function talkIn(room: string, me: { id: string; name: string }, ask: Ask, { wait = pause, now = () => Date.now(), name = () => crypto.getRandomValues(new Uint32Array(4)).join('-') } = {}): Talk {
	const lines = writable<Line[]>([]), read = writable(false), refused = writable<Refused | null>(null);
	let here: Line[] = [], stopped = false;
	/** The newest message the server has told of: the next question begins there. */
	let last: string | undefined;
	const queue: Array<{ line: Line; tried: boolean }> = [];
	let sending: Promise<void> | null = null, looking: Promise<void> | null = null;

	const show = () => {
		// What is on its way stands at the end, as it does in the app.
		here.sort((a, b) => Number(!a.id) - Number(!b.id) || a.at - b.at);
		lines.set([...here]);
	};
	function take(message: Written): void {
		last = message.id;
		if (here.some(({ id }) => id === message.id)) return;
		const mine = String(message.user_id) === me.id;
		// The answer got lost and the message did not: it is this one.
		const sent = mine && queue.find(({ line, tried }) => tried && !line.id && line.text === message.content);
		if (sent) return void arrived(sent.line, message.id, message.created_at);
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
	}

	async function readOn(): Promise<void> {
		let answer = await ask(`messages/${encodeURIComponent(room)}?limit=${last ? 100 : PAGE}${last ? `&after=${encodeURIComponent(last)}` : ''}`);
		// The one it went on from is gone.
		if (answer.status === 404 && last) { last = undefined; answer = await ask(`messages/${encodeURIComponent(room)}?limit=${PAGE}`); }
		if (!answer.ok) throw Object.assign(new Error(`messages: ${answer.status}`), { status: answer.status });
		const { messages } = await answer.json() as { messages: Written[] };
		for (const message of [...messages].sort((a, b) => a.created_at - b.created_at)) take(message);
		show();
		read.set(true);
	}
	const look = () => (looking ??= readOn().finally(() => { looking = null; }));

	async function deliver(one: (typeof queue)[number]): Promise<void> {
		const { line } = one;
		for (let tries = 0, broken = 0; !stopped; tries++) {
			if (line.id) return; // read in the room before its own answer came or was given up
			if (tries) {
				line.waiting = 'again';
				show();
				await wait(Math.min(1000 * 2 ** tries, 15_000));
				await looking?.catch(() => {});
				// Without a look nobody knows whether it is there. Only a plain no to reading is no reason to wait.
				const unsure = await look().then(() => false, (cause: { status?: number }) => !(cause.status && cause.status < 500 && cause.status !== 429));
				if (line.id) return;
				if (unsure) continue;
			}
			one.tried = true;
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
			// It was looked for each time before it went out again, and it was not there.
			broken = status >= 500 ? broken + 1 : 0;
			if (broken < BROKEN && (status >= 500 || status === 429 || status === 408 || status < 400)) continue;
			here = here.filter((other) => other !== line);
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
			queue.push({ line, tried: false });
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
