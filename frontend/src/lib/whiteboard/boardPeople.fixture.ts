// Several people on one whiteboard, for the tests: the app's own board code, once for each person, against a
// small stand-in for the server, the lines to it and the canvas. Time is made up, so that minutes take
// milliseconds, and everything that happens by chance comes from the seed.

import { applyChange, keysOf } from './boardChange';

type Any = any;
const HERE = new URL('./', import.meta.url).pathname;
export const CHANNEL = 'room', BOARD = 'channel:room';

/** The app's board code as one text, with stand-ins for what is outside of it. */
async function boardCode(): Promise<string> {
	const outside: Record<string, string> = {
		'$lib/socket-manager': 'export const { getSocket, socket, connected, currentUser } = env;',
		'$lib/tauri-platform': 'export const isTauriRuntime = () => false;',
		'$lib/api/channelAccess': 'export const channelJoinSettled = async () => {};',
		'$lib/serverUrl': "export const getServerUrl = () => 'http://127.0.0.1';",
		'$lib/authSession': "export const getAuthToken = () => 'token', getGuestSessionId = () => null;",
		'../fileLinks/fetchSigned': 'export const fetchUpload = env.load;',
		'./imageImports': 'export const uploadWhiteboardImage = env.upload;',
		app: `import * as sync from '${HERE}boardSync';
			import { boardStore } from '${HERE}boardStore';
			import * as paint from '${HERE}rasterLayers';
			env.app = { ...sync, boardStore, ...paint };`
	};
	const built = await Bun.build({
		entrypoints: ['app'], format: 'iife',
		plugins: [{
			name: 'outside',
			setup(build) {
				build.onResolve({ filter: /.*/ }, ({ path }) => path in outside ? { path, namespace: 'outside' } : undefined);
				build.onLoad({ filter: /.*/, namespace: 'outside' }, ({ path }) => ({ contents: outside[path], loader: 'ts', resolveDir: HERE }) as Any);
			}
		}]
	});
	return built.outputs[0].text();
}
const code = await boardCode();

// ---------------------------------------------------------------------------
// The canvas: a list of the points something was painted on. Colours only cover each other.
// ---------------------------------------------------------------------------

const ROW = 8192;
type Points = Map<number, number>;

class Context {
	globalCompositeOperation = 'source-over';
	globalAlpha = 1;
	fillStyle: Any = null;
	#kept: string[] = [];
	constructor(readonly canvas: Canvas) {}
	save() { this.#kept.push(this.globalCompositeOperation); }
	restore() { this.globalCompositeOperation = this.#kept.pop()!; }
	scale() {}
	translate() {}
	#put(x: number, y: number, colour: number) {
		if (x < 0 || y < 0 || x >= this.canvas.width || y >= this.canvas.height) return;
		const at = y * ROW + x, { points } = this.canvas;
		if (this.globalCompositeOperation === 'destination-out') points.delete(at);
		else if (this.globalCompositeOperation === 'source-over' || points.has(at)) points.set(at, colour);
	}
	drawImage(from: { points: Points }, left = 0, top = 0) {
		for (const [at, colour] of [...from.points]) this.#put(at % ROW + Math.round(left), Math.floor(at / ROW) + Math.round(top), colour);
	}
	clearRect(left: number, top: number, width: number, height: number) {
		for (const at of [...this.canvas.points.keys()]) {
			const x = at % ROW, y = Math.floor(at / ROW);
			if (x >= left && y >= top && x < left + width && y < top + height) this.canvas.points.delete(at);
		}
	}
	createRadialGradient() { return { addColorStop() {} }; }
	fillRect(left: number, top: number, width: number, height: number) {
		const colour = 0xff000000 + (typeof this.fillStyle === 'string' ? parseInt(this.fillStyle.slice(1), 16) : 0);
		for (let y = top; y < top + height; y++) for (let x = left; x < left + width; x++) this.#put(x, y, colour);
	}
	getImageData(left: number, top: number, width: number, height: number) {
		const all = new Uint32Array(width * height);
		for (const [at, colour] of this.canvas.points) {
			const x = at % ROW - left, y = Math.floor(at / ROW) - top;
			if (x >= 0 && y >= 0 && x < width && y < height) all[y * width + x] = colour;
		}
		return { width, height, data: new Uint8ClampedArray(all.buffer) };
	}
	putImageData({ width, data }: Any, left: number, top: number) {
		new Uint32Array(data.buffer).forEach((colour, index) => {
			const at = (top + Math.floor(index / width)) * ROW + left + index % width;
			if (colour) this.canvas.points.set(at, colour);
			else this.canvas.points.delete(at);
		});
	}
}

class Canvas {
	width = 0;
	height = 0;
	dataset = {};
	points: Points = new Map();
	#context = new Context(this);
	getContext() { return this.#context; }
	toBlob(done: (blob: Any) => void) { done({ picture: { width: this.width, height: this.height, points: new Map(this.points) } }); }
}

// ---------------------------------------------------------------------------
// Everybody, the server and the lines between them
// ---------------------------------------------------------------------------

export interface Lines {
	/** How long a message is under way, an upload takes and a picture loads: the longest, in milliseconds. */
	message: number;
	upload: number;
	/** How many of the saves are refused because too much came at once, and of the live changes that are left out. */
	refused?: number;
	/** How many of the saves are dropped without a word. */
	dropped?: number;
	/** The most bytes a board may have. A live change may have 128 KB, as on the server. */
	largest?: number;
	/** The server is an older one: it takes and gives only whole boards. */
	old?: boolean;
}

/** Who may do what on a board, as the server reads it. */
const rules = ({ policy }: Any): string => {
	const { access = 'open', writeAccess = 'anyone', drawRole = 'participants', drawRoles = [] } = policy ?? {};
	return JSON.stringify([access, writeAccess, drawRole, drawRoles]);
};

const bytes = (value: Any): number => new TextEncoder().encode(JSON.stringify(value)).length;

export class BoardPeople {
	now = 1_000_000;
	#waiting: Array<{ at: number; order: number; run: () => void }> = [];
	#order = 0;
	#seed: number;
	/** The server's boards, the pictures it has, and who is on which board. */
	board: Any = null;
	pictures = new Map<string, Any>();
	people: Person[] = [];
	/** Why the server takes nothing from anybody, if it does not. */
	refuses = '';
	/** Why it does not open the board, if it does not, and whether everybody may only look at it. */
	closed = '';
	looksOnly = false;
	/** Whether this message from the server never arrives. */
	loses: (to: Any, event: string, payload: Any) => boolean = () => false;
	/** Which things each version changed, as far as the server knows. */
	changed = new Map<number, string[]>();

	constructor(seed: number, readonly lines: Lines) { this.#seed = seed * 7919 + 1; }

	/** From 0 up to 1, always the same for one seed. */
	chance = (): number => {
		this.#seed = (this.#seed * 48271) % 2147483647;
		return (this.#seed % 100_000) / 100_000;
	};
	one = <T>(of: T[]): T => of[Math.floor(this.chance() * of.length)];

	after(ms: number, run: () => void): Any {
		const event = { at: this.now + Math.max(0, ms), order: this.#order++, run };
		this.#waiting.push(event);
		return event;
	}
	cancel(event: Any) { this.#waiting = this.#waiting.filter((one) => one !== event); }

	/** Let this much time go by. Without a time until nothing is left to happen. */
	async pass(ms = Infinity): Promise<void> {
		const until = this.now + ms, end = this.now + 3_600_000;
		for (;;) {
			await new Promise((resolve) => setImmediate(resolve));
			const next = this.#waiting.reduce<Any>((first, one) => !first || one.at < first.at || (one.at === first.at && one.order < first.order) ? one : first, null);
			if (!next || next.at > until) break;
			if (next.at > end) throw new Error('it never becomes quiet');
			this.cancel(next);
			this.now = Math.max(this.now, next.at);
			next.run();
		}
		if (Number.isFinite(ms)) this.now = until;
	}

	/** Somebody whose name starts with "old" has a page from before saves of only what changed. */
	async person(name: string, old = name.startsWith('old')): Promise<Person> {
		const person = new Person(this, name, this.people.length + 1);
		person.old = old;
		this.people.push(person);
		await person.connect();
		return person;
	}

	/** The owner, on a page somewhere else, changes who may do what on the board. */
	rule(policy: Any) {
		this.board = { ...this.board, policy, version: this.board.version + 1 };
		for (const { line } of this.people) if (line?.joined) line.say('whiteboard:snapshot', { document: this.board });
	}

	/** What one person's app sends has arrived. */
	hear(from: Line, event: string, { document, patch, changes, saveId, base, change }: Any) {
		const board = this.board, refuses = this.refuses || (this.looksOnly ? 'READ_ONLY' : ''), toOthers = (event: string, payload: Any, which = (_: Line) => true) => {
			for (const { line } of this.people) if (line && line !== from && line.joined && which(line)) line.say(event, payload);
		};
		if (event === 'whiteboard:join') {
			if (this.closed) return from.say('whiteboard:error', { code: this.closed });
			from.joined = true;
			from.changes = !!changes && !this.lines.old && !from.old;
			from.say('whiteboard:joined', { document: board, capability: { read: true, write: !this.looksOnly, ...(from.changes ? { changes: true, ...(this.lines.largest ? { maxBytes: this.lines.largest } : {}) } : {}) } });
		} else if (event === 'whiteboard:leave') {
			from.joined = false;
			from.say('whiteboard:left', {});
		} else if (event === 'whiteboard:patch') {
			if (this.chance() < (this.lines.refused ?? 0)) return from.changes ? from.say('whiteboard:left-out', {}) : undefined;
			if (bytes(patch) > 128 * 1024) return from.say('whiteboard:error', { code: 'PAYLOAD_TOO_LARGE' });
			if (refuses) return from.say('whiteboard:error', { code: refuses });
			toOthers(event, { patch });
			from.say('whiteboard:ack', { patchId: '', version: board.version });
		} else if (event === 'whiteboard:snapshot') {
			if (this.chance() < (this.lines.dropped ?? 0)) return;
			if (this.chance() < (this.lines.refused ?? 0)) return from.say('whiteboard:error', { code: 'RATE_LIMITED' });
			if (bytes(document) > (this.lines.largest ?? Infinity)) return from.say('whiteboard:error', { code: 'PAYLOAD_TOO_LARGE' });
			if (refuses || rules(document) !== rules(board)) return from.say('whiteboard:error', { code: refuses || 'READ_ONLY' });
			if (document.version !== board.version) return from.say('whiteboard:error', { code: 'VERSION_CONFLICT' });
			this.board = { ...document, version: board.version + 1 };
			toOthers(event, { document: this.board });
			from.say('whiteboard:ack', { patchId: null, version: this.board.version });
		} else if (event === 'whiteboard:save' && !this.lines.old) {
			if (this.chance() < (this.lines.dropped ?? 0)) return;
			const refuse = (code: string) => from.say('whiteboard:error', { code, saveId, maxBytes: this.lines.largest ?? 2 * 1024 * 1024 });
			// Like the server with the address of a file from somewhere else.
			const sent = JSON.stringify(change);
			change = JSON.parse(sent, (_, value) => typeof value === 'string' && value.startsWith('elsewhere/') ? undefined : value);
			if (this.chance() < (this.lines.refused ?? 0)) return refuse('RATE_LIMITED');
			if (refuses) return refuse(refuses);
			const next = applyChange(board, change, board.version + 1) as Any;
			let same = base <= board.version;
			for (let version = base + 1; same && version <= board.version; version++) {
				const known = this.changed.get(version);
				same = !!known && !keysOf(change).some((key) => known.includes(key) && !this.#asBefore(board, next, key));
			}
			if (!next || !same) return refuse('VERSION_CONFLICT');
			if (bytes(next) > (this.lines.largest ?? Infinity)) return refuse('PAYLOAD_TOO_LARGE');
			if (rules(next) !== rules(board)) return refuse('READ_ONLY');
			this.board = JSON.parse(JSON.stringify(next));
			this.changed.set(next.version, keysOf(change));
			toOthers('whiteboard:saved', { version: next.version, change }, (line) => line.changes);
			toOthers('whiteboard:snapshot', { document: this.board }, (line) => !line.changes);
			from.say('whiteboard:ack', { patchId: null, version: next.version, saveId, ...(JSON.stringify(change) === sent ? {} : { differs: true }) });
		}
	}

	/** Whether this change leaves the thing as the server has it. */
	#asBefore(board: Any, next: Any, key: string): boolean {
		const [list, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
		const one = ({ [list]: things = [] }: Any) => JSON.stringify(sorted(things.find((thing: Any) => thing.id === id) ?? null));
		return !next || one(board) === one(next);
	}
}

const sorted = (value: Any): Any => Array.isArray(value) ? value.map(sorted)
	: value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value;

/** One connection. What is on its way when it breaks may still reach the server; the app hears nothing more. */
class Line {
	joined = false;
	broken = false;
	/** The page on it takes others' saves as only what changed. `old`: that page is from before. */
	changes = false;
	#heard = new Map<string, Set<(payload: Any) => void>>();
	#last = { up: 0, down: 0 };
	constructor(readonly all: BoardPeople, readonly sent: Person['sent'], readonly old = false) {}
	on(event: string, run: (payload: Any) => void) { this.#heard.set(event, (this.#heard.get(event) ?? new Set()).add(run)); }
	off(event: string, run: (payload: Any) => void) { this.#heard.get(event)?.delete(run); }
	#send(way: 'up' | 'down', run: () => void) {
		this.#last[way] = Math.max(this.#last[way], this.all.now + this.all.chance() * this.all.lines.message);
		this.all.after(this.#last[way] - this.all.now, run);
	}
	emit(event: string, payload: Any) {
		const sent = JSON.parse(JSON.stringify(payload));
		this.sent.push({ event, payload: sent, bytes: bytes(payload) });
		if (!this.broken) this.#send('up', () => { if (!this.broken || this.all.chance() < 0.5) this.all.hear(this, event, sent); });
	}
	say(event: string, payload: Any) {
		if (this.all.loses(this, event, payload)) return;
		const told = JSON.stringify({ boardId: BOARD, ...payload });
		this.#send('down', () => { if (!this.broken) for (const run of [...(this.#heard.get(event) ?? [])]) run(JSON.parse(told)); });
	}
}

const store = (value: Any) => {
	const listeners = new Set<(value: Any) => void>();
	return { set(next: Any) { value = next; for (const run of [...listeners]) run(next); }, subscribe(run: (value: Any) => void) { listeners.add(run); run(value); return () => listeners.delete(run); } };
};

/** One person: their app, and what they do with it. */
export class Person {
	line: Line | null = null;
	/** Their page is from before saves of only what changed. */
	old = false;
	/** Uploads and pictures go another way than the live connection, so that one can work without the other. */
	files = true;
	app: Any;
	/** What the app says: errors, and how many things are there twice. */
	said: Any[] = [];
	#env: Any;
	#session: Any = null;
	#uploads = 0;
	/** What the page wants to know before it is closed. */
	#closing = new Set<(event: Any) => void>();
	/** Everything this person's app sent: what it was, and how many bytes. */
	sent: Array<{ event: string; payload: Any; bytes: number }> = [];
	/** The page that is open. What an earlier one still had under way does not happen. */
	#page: Any;

	constructor(readonly all: BoardPeople, readonly name: string, readonly id: number) { this.#start(); }

	/** The page is loaded: nothing of what it held before is left. */
	#start() {
		const { all, name, id } = this, page = this.#page = {}, closing = this.#closing = new Set();
		const later = (run: () => void, ms = 0) => all.after(ms, () => { if (this.#page === page) run(); });
		const slow = (run: () => Any) => new Promise((resolve, reject) => {
			later(() => { if (this.files) resolve(run()); else reject(new Error('no connection')); }, all.chance() * all.lines.upload);
		});
		const blobs = new Map<string, Any>();
		this.#env = {
			socket: store(null), connected: store(false), currentUser: store({ id: `s${id}`, dbUserId: id }), getSocket: () => this.#page === page ? this.line : null,
			upload: (_: string, { picture }: Any) => slow(() => {
				const fileId = `${name}-${this.#uploads += 1}`;
				all.pictures.set(fileId, picture);
				return { fileId, fileUrl: `/${fileId}` };
			}),
			load: (url: string) => slow(() => ({ ok: true, blob: async () => ({ picture: all.pictures.get(url.split('/').at(-1)!) }) }))
		};
		const globals = {
			env: this.#env,
			document: { hidden: false, addEventListener() {}, removeEventListener() {}, createElement: () => new Canvas() },
			window: {
				addEventListener: (event: string, run: (event: Any) => void) => { if (event === 'beforeunload') closing.add(run); },
				removeEventListener: (_: string, run: (event: Any) => void) => { closing.delete(run); }
			},
			setTimeout: later,
			clearTimeout: (event: Any) => all.cancel(event),
			Date: { now: () => all.now },
			Math: Object.create(Math, { random: { value: all.chance } }),
			File: class { picture: Any; constructor([blob]: Any[]) { this.picture = blob.picture; } },
			URL: class extends URL {
				static createObjectURL(blob: Any) { blobs.set(`blob:${blobs.size}`, blob.picture); return `blob:${blobs.size - 1}`; }
				static revokeObjectURL() {}
			},
			Image: class {
				width = 0; height = 0; points: Points = new Map(); onload = () => {};
				set src(url: string) { Object.assign(this, blobs.get(url)); queueMicrotask(() => this.onload()); }
			},
			console: { ...console, warn() {} }
		};
		new Function(...Object.keys(globals), code)(...Object.values(globals));
		this.app = this.#env.app;
	}

	async connect() {
		this.files = true;
		if (this.line) return;
		this.line = new Line(this.all, this.sent, this.old);
		this.#env.socket.set(this.line);
		this.#env.connected.set(true);
	}
	async reload() {
		if (this.line) this.line.broken = true;
		this.line = this.#session = null;
		this.#start();
		await this.connect();
		this.open();
	}
	/** The live connection breaks. The app notices it a moment later. `files`: uploads still get through. */
	disconnect(files = false) {
		this.files = files;
		const line = this.line;
		if (!line || line.broken) return;
		line.broken = true;
		this.all.after(this.all.chance() * 3000, () => {
			this.line = null;
			this.#env.socket.set(null);
			this.#env.connected.set(false);
		});
	}

	get onBoard() { return !!this.#session; }
	open() {
		if (this.#session) return;
		this.app.boardStore.reset();
		this.#session = this.app.createSyncSession(CHANNEL, { onError: ({ code }: Any) => this.said.push(code), onKeptBoth: (count: number) => this.said.push(count) });
	}
	leave() {
		this.#session?.destroy();
		this.#session = null;
		this.app.boardStore.reset();
	}

	/** Somebody else signs in on this page. */
	becomes(id: number) { this.#env.currentUser.set({ id: `s${id}`, dbUserId: id }); }

	/** Whether the browser asks before it closes this page. */
	asksBeforeClosing(): boolean {
		let asked = false;
		for (const run of [...this.#closing]) run({ preventDefault() { asked = true; } });
		return asked;
	}

	/** What one of the app's signals says now. */
	now(signal: 'boardFill' | 'boardRefused' | 'boardSyncError'): Any {
		let value: Any;
		this.app[signal]?.subscribe((now: Any) => { value = now; })();
		return value;
	}

	/** Where this person looks, the layer they draw on, and what they have selected. */
	place(): Any {
		let now: Any;
		this.app.boardStore.subscribe((state: Any) => { now = state; })();
		return { viewport: now.viewport, layer: now.activeLayerId, selected: [...now.selection].sort() };
	}

	board(): Any { return this.app.boardStore.getSnapshotDocument(this.#session ? undefined : BOARD); }
	paintLayer(): Any { return this.board().layers.find(({ mode }: Any) => mode === 'raster'); }
	/** What is on this person's screen of a paint layer. */
	screen(layerId = this.paintLayer()?.id): Points {
		const canvas = Object.assign(new Canvas(), { width: 2048, height: 2048 });
		this.app.renderRasterLayer(canvas.getContext(), layerId, { x: 0, y: 0, zoom: 1 });
		return canvas.points;
	}

	/** A stroke of ten points to the right, and the same `also` over there. It takes this long. */
	async stroke(x: number, y: number, colour: string, { ms = 0, eraser = false, also = null as { x: number; y: number } | null } = {}) {
		const { id } = this.paintLayer(), { app } = this;
		app.beginRasterStroke(id);
		for (const { x: left, y: top } of also ? [{ x, y }, also] : [{ x, y }]) {
			app.paintRasterDab(id, left, top, 2, colour, 1, 1, 1, eraser);
			if (ms) await this.all.pass(ms);
			app.paintRasterSegment(id, left, top, left + 10, top, 2, colour, 1, 1, 1, eraser);
		}
		void app.commitRasterLayer(BOARD, id);
	}
}

/** The points a paint layer as the server has it shows to somebody who opens the board. */
export function stored(all: BoardPeople, layer: Any): Points {
	const canvas = Object.assign(new Canvas(), { width: 2048, height: 2048 });
	if (layer?.assetId) canvas.getContext().drawImage(all.pictures.get(layer.assetId), layer.assetOffsetX, layer.assetOffsetY);
	return canvas.points;
}
