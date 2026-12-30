/**
 * callLine.ts: how much of a picture may be on its way over the one connection to the server.
 *
 * Voice, pictures and chat share that connection and go through it one after another. A picture that is
 * handed over faster than the line takes it away makes every word behind it wait, and the browser does not
 * say how much is still on its way. So small marks go along between the pieces of a picture. The server
 * answers a mark at once (`wabidb-ping`, `wabidb-pong`), and it reads everything in order: what was sent
 * before an answered mark has arrived, and an answer that takes longer than this line needs on a quiet
 * moment says how long a word has to wait now. Only as much of a picture is under way as keeps that short.
 */

/** A word may wait this much longer than on the quiet line before the picture has to give way. */
const TOO_LATE_MS = 120;
/** Below this there is room for more. */
const EASY_MS = 60;
/** Bytes under way: on a line that is nearly full of voice alone, each of them waits for a long time. */
const SMALLEST = 1_500;
const LARGEST = 128_000;
const FIRST = 6_000;
/** A mark that goes out with less than this before it says how long the quiet line takes. */
const QUIET = 2_000;
/** The quiet time of a line is forgotten after one to two of these: another network has another one. */
const QUIET_FOR_MS = 15_000;
const MARK_EVERY_MS = 200;
const QUIET_MARK_EVERY_MS = 500;
const MOST_MARKS = 32;
/** A server from before the marks never answers: then the line cannot be measured. */
const NO_ANSWER_MS = 6_000;
/** So long after it was too much, a full line still says that it carries no more. */
const TIGHT_FOR_MS = 5_000;
const WHOLE_PIECE = 16 * 1024;
const SMALLEST_PIECE = 1_000;

interface Mark {
	id: number; at: number; handed: number;
	/** Bytes before it that were still under way. */
	ahead: number;
	/** Told how much longer than a small one it took. */
	tried?: (longer: number, now: number) => void;
}

export class CallLine {
	private handed = 0;
	private arrived = 0;
	private window = FIRST;
	private marks: Mark[] = [];
	private marked = { at: -Infinity, handed: 0 };
	private trips: number[] = [];
	private rates: number[] = [];
	private quietNow = Infinity;
	private quietBefore = Infinity;
	private quietSince = 0;
	/** The last piece that wanted to go had to wait. */
	private full = false;
	private cutAt = -Infinity;
	private firstMarkAt = Infinity;
	private answered = false;
	private heardAt = -Infinity;
	private readonly waiting = new Set<() => void>();
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(private readonly socket: any, private readonly now: () => number = () => performance.now()) {}

	/** Bytes of pictures that were handed over and have not arrived yet, as far as is known. */
	get underWay(): number { return this.handed - this.arrived; }

	/** The marks come back, so what this says is measured. */
	get measured(): boolean { return this.answered; }

	/** No answers at all: an older server. Then only the browser's own queue says that the line is full. */
	private get blind(): boolean { return !this.answered && this.now() - this.firstMarkAt > NO_ANSWER_MS; }

	private get clogged(): boolean { return (this.socket.io?.engine?.transport?.ws?.bufferedAmount ?? 0) > LARGEST / 2; }

	/** The size of one piece of a picture: small on a weak line, because a word cannot go past a piece that is on its way. */
	get piece(): number { return !this.listens || this.blind ? WHOLE_PIECE : Math.max(SMALLEST_PIECE, Math.min(WHOLE_PIECE, Math.floor(this.window / 4))); }

	/** Whether another piece may go now. When nothing is under way, one always may. */
	hasRoom(bytes: number): boolean {
		if (!this.listens) return true;
		this.full = this.clogged || !(this.blind || this.underWay <= 0 || this.underWay + bytes <= this.window);
		return !this.full;
	}

	/** Pieces wait because the line really carries no more, and not only because nobody knows yet whether it does. */
	get tight(): boolean { return this.full && (this.clogged || this.now() - this.cutAt < TIGHT_FOR_MS); }

	/** A piece of a picture went out. */
	took(bytes: number): void {
		if (!this.listens) return;
		this.handed += bytes;
		if (this.blind) this.arrived = this.handed;
		else if (this.handed - this.marked.handed >= this.window / 3 || this.now() - this.marked.at >= MARK_EVERY_MS) this.mark();
	}

	/** How much longer than on its quiet moments the line takes now, in ms. */
	late(): number {
		if (!this.trips.length) return 0;
		const oldest = this.marks.length ? this.now() - this.marks[0].at : 0;
		return Math.max(0, Math.max(Math.min(...this.trips), oldest) - this.quiet);
	}

	/** For how long nothing at all has come, although an answer is due. On a line that is only full they come late, one after the other. */
	silent(): number {
		return this.answered && this.marks.length ? this.now() - Math.max(this.heardAt, this.marks[0].at) : 0;
	}

	/** Something else came in over this line, so it is not dead. */
	heard(): void { this.heardAt = this.now(); }

	private get quiet(): number { return Math.min(this.quietNow, this.quietBefore); }

	/** Bytes of pictures a second that the line carries, when it is tight. */
	get carries(): number | undefined { return this.rates.length ? Math.max(...this.rates) : undefined; }

	/** `goOn` is called whenever there may be room again. Marks go out while anybody listens. */
	listen(goOn: () => void): () => void {
		if (!this.waiting.size) this.start();
		this.waiting.add(goOn);
		return () => {
			if (this.waiting.delete(goOn) && !this.waiting.size) this.stop();
		};
	}

	/** Also called by a timer, every 200 ms while anybody listens. */
	tick(): void {
		if (!this.listens || this.socket.connected === false) return;
		if (this.now() - this.marked.at >= (this.handed > this.marked.handed ? MARK_EVERY_MS : QUIET_MARK_EVERY_MS)) this.mark();
		this.tell();
	}

	private get listens(): boolean { return typeof this.socket?.on === 'function'; }

	private tell(): void { for (const goOn of [...this.waiting]) goOn(); }

	/** A mark that carries so many bytes there and back: whether the line takes more than it does now. `tried` hears nothing
	 *  when the connection ends before the answer. */
	tryWith(bytes: number, tried: NonNullable<Mark['tried']>): void { this.mark({ tried, fill: noise(bytes) }); }

	private mark({ tried, fill }: { tried?: Mark['tried']; fill?: string } = {}): void {
		// The line is dead: the oldest says for how long, and a new one has to tell when it is back. The server loses answers
		// that it cannot send, so the ones under way may never come.
		if (this.marks.length >= MOST_MARKS) this.marks.splice(1, 1);
		const at = this.now();
		const mark = { id: nextMark++, at, handed: this.handed, ahead: this.underWay, tried };
		this.marks.push(mark);
		this.marked = mark;
		if (this.firstMarkAt === Infinity) this.firstMarkAt = at;
		this.socket.emit('wabidb-ping', { mark: mark.id, fill });
	}

	private readonly onAnswer = (data: unknown): void => {
		const id = (data as { mark?: unknown } | null)?.mark;
		const index = this.marks.findIndex((mark) => mark.id === id);
		if (index < 0) return;
		const mark = this.marks[index], now = this.now(), trip = Math.max(1, now - mark.at);
		this.marks.splice(0, index + 1);
		mark.tried?.(trip - this.quiet, now);
		this.answered = true;
		this.heard();
		const came = Math.max(0, mark.handed - this.arrived);
		this.arrived += came;
		this.trips = [...this.trips.slice(-2), trip];
		const rate = mark.ahead * 1000 / trip;
		this.rates = [...this.rates.slice(-4), rate];
		this.noteQuiet(trip, mark.ahead <= QUIET, now);

		const late = this.late();
		if (late > TOO_LATE_MS) {
			// One cut for each trip: what is under way already cannot be taken back.
			if (now - this.cutAt > Math.max(MARK_EVERY_MS, trip)) {
				// When it was full, what got through says how much may be under way without anybody waiting for it.
				const fits = mark.ahead > this.window / 2 ? rate * (this.quiet + EASY_MS) / 1000 : Infinity;
				this.window = Math.max(SMALLEST, Math.min(this.window * 0.6, fits));
				this.cutAt = now;
			}
		} else if (this.full && late < EASY_MS) {
			// Twice as much with each trip until it was too much once, then with care.
			this.window = Math.min(LARGEST, this.window + (this.cutAt === -Infinity ? came : came * 0.15));
		}
		this.tell();
	};

	private noteQuiet(trip: number, quiet: boolean, now: number): void {
		if (quiet && now - this.quietSince > QUIET_FOR_MS) {
			this.quietBefore = this.quietNow;
			this.quietNow = Infinity;
			this.quietSince = now;
		}
		if (quiet || trip < this.quiet) this.quietNow = Math.min(this.quietNow, trip);
	}

	/** A new connection knows nothing of the one before. */
	private readonly reset = (): void => {
		Object.assign(this, { handed: 0, arrived: 0, window: FIRST, marks: [], marked: { at: -Infinity, handed: 0 }, trips: [], rates: [],
			quietNow: Infinity, quietBefore: Infinity, full: false, cutAt: -Infinity, firstMarkAt: Infinity, heardAt: -Infinity });
	};

	private start(): void {
		if (!this.listens) return;
		this.reset();
		this.socket.on('wabidb-pong', this.onAnswer);
		this.socket.on('disconnect', this.reset);
		this.tick();
		this.timer = globalThis.setInterval(() => this.tick(), MARK_EVERY_MS);
	}

	private stop(): void {
		if (this.timer !== null) globalThis.clearInterval(this.timer);
		this.timer = null;
		this.socket.off?.('wabidb-pong', this.onAnswer);
		this.socket.off?.('disconnect', this.reset);
	}
}

/** So many letters that no packing on the way makes smaller. */
function noise(bytes: number): string {
	return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(Math.ceil(bytes * 3 / 4)))));
}

let nextMark = 1;
const lines = new WeakMap<object, CallLine>();

/** The line of this connection. Every call over it shares it. */
export function lineOf(socket: object): CallLine {
	let line = lines.get(socket);
	if (!line) lines.set(socket, line = new CallLine(socket));
	return line;
}
