/**
 * callLine.ts: how much of a picture may be on its way over the one connection to the server.
 *
 * Voice, pictures and chat share that connection and go through it one after another. A picture that is
 * handed over faster than the line takes it away makes every word behind it wait, and the browser does not
 * say how much is still on its way. So small marks go along between the pieces of a picture. The server
 * answers a mark at once (`wabidb-ping`, `wabidb-pong`), and it reads everything in order: what was sent
 * before an answered mark has arrived, and an answer that takes longer than this line needs on a quiet
 * moment says how long a word has to wait now. While that is too long no piece of a picture goes at all.
 *
 * How much may be under way gets less only when the answers stay late. A lost packet holds everything up for a moment, and
 * then it comes in one go: that says nothing about how much the line carries. And when the way itself has become longer, the
 * pictures grow as fast again as at the beginning.
 */

/** A word may wait this much longer than on the quiet line before the picture has to give way. */
const TOO_LATE_MS = 120;
/** Below this there is room for more. */
const EASY_MS = 60;
/** Some lines are late now and then although nothing of a picture is on them. A picture that gave way to that would never
 *  come back, so there a word may wait longer, but no more than this; and not at all once the voices are packed thin. */
const AT_MOST_LATE_MS = 250;
const UNEVEN_FOR_MS = 300_000;
/** Bytes under way: on a line that is nearly full of voice alone, each of them waits for a long time. */
const SMALLEST = 1_500;
const LARGEST = 128_000;
const FIRST = 6_000;
/** More than a trip of what goes out in a second would only make the line full. */
const TO_SPARE_MS = 100;
/** The way may get longer. That is so when every answer has been as slow for this long, and nothing was in its way. */
const SLOWER_FOR_MS = 3_000;
const AS_SLOW_MS = 30;
const SLOWER_AT_MOST_MS = 1_000;
/** The voices get used to no more than this. Beyond it they are late, whatever the reason. */
const VOICES_SLOWER_AT_MOST_MS = 250;
const MARK_EVERY_MS = 200;
const QUIET_MARK_EVERY_MS = 500;
/** Pictures that come on time keep nothing waiting: when the answers are late all the same, the way has become longer. */
const IN_THE_WAY_MS = 150;
/** Answers that came within so long of each other came in one go. That is one moment, and the quickest of them counts. */
const ONE_MOMENT_MS = 40;
/** The line is full when this many moments were late, one after the other. */
const MOMENTS = 3;
/** Older ones say nothing about the line as it is now. */
const LAST_MOMENT_MS = 1_000;
/** A piece that wanted to go had to wait, not longer ago than this. */
const FULL_FOR_MS = 300;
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
interface Answer { at: number; trip: number }
const quickestOf = (answers: Answer[]): number => Math.min(...answers.map(({ trip }) => trip));

export class CallLine {
	private handed = 0;
	/** Of these, what has really gone out: in a locked call each piece has to be locked first. */
	private out = 0;
	private arrived = 0;
	/** Which connection it is: a piece of the one before does not count for the next. */
	private row = 0;
	private window = FIRST;
	private perSecond = Infinity;
	private marks: Mark[] = [];
	private marked = { at: -Infinity, handed: 0 };
	private trips: number[] = [];
	private rates: number[] = [];
	/** What a small mark takes there and back when nothing is in its way, now and at best. */
	private quiet = Infinity;
	private quickest = Infinity;
	private slower: Answer[] = [];
	/** How late the line is now and then by itself. `alone`: it was on time, and no picture has been on it since. */
	private itself = { late: 0, at: -Infinity };
	private alone = false;
	/** When a picture of somebody else came last, and when one came that had to wait. */
	private othersAt = -Infinity;
	private othersLateAt = -Infinity;
	private moments: Answer[] = [];
	private refusedAt = -Infinity;
	private cutAt = -Infinity;
	/** So much later than usual were the last moments, all of them, in ms. */
	behind = 0;
	/** The voices are packed thin. A line that needs that has nothing to give away for a picture. */
	wordsFirst = false;
	private firstMarkAt = Infinity;
	private answered = false;
	private readUntil = -Infinity;
	private heardAt = -Infinity;
	private readonly waiting = new Set<() => void>();
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(private readonly socket: any, private readonly now: () => number = () => performance.now()) {}

	/** Bytes of pictures that were handed over and have not arrived yet, as far as is known. */
	get underWay(): number { return this.handed - this.arrived; }

	/** The marks come back, so what this says is measured. */
	get measured(): boolean { return this.answered; }

	/** The server has answered a mark that went out after this moment, so it has read everything from before. */
	hasRead(at: number): boolean { return this.readUntil > at; }

	/** No answers at all: an older server. Then only the browser's own queue says that the line is full. */
	private get blind(): boolean { return !this.answered && this.now() - this.firstMarkAt > NO_ANSWER_MS; }

	private get clogged(): boolean { return (this.socket.io?.engine?.transport?.ws?.bufferedAmount ?? 0) > LARGEST / 2; }

	/** The size of one piece of a picture: small on a weak line, because a word cannot go past a piece that is on its way. */
	get piece(): number { return !this.listens || this.blind ? WHOLE_PIECE : Math.max(SMALLEST_PIECE, Math.min(WHOLE_PIECE, Math.floor(this.window / 4))); }

	/** Whether another piece may go now: never while words wait. */
	hasRoom(bytes: number): boolean {
		if (!this.listens) return true;
		const room = !this.clogged && (this.blind || (this.late() <= TOO_LATE_MS + this.uneven && (this.underWay <= 0 || this.underWay + bytes <= this.window)));
		if (!room) this.refusedAt = this.now();
		return room;
	}

	private get full(): boolean { return this.now() - this.refusedAt < FULL_FOR_MS; }

	/** Pieces wait because the line really carries no more, and not only because nobody knows yet whether it does. */
	get tight(): boolean { return this.full && (this.clogged || this.behind >= EASY_MS || this.now() - this.cutAt < TIGHT_FOR_MS); }

	/** So many bytes of pictures go out in a second at most. */
	carriesAtMost(perSecond: number): void { this.perSecond = perSecond; }

	/** A piece of a picture was handed over. `gone`: done when it has gone out, if that takes a moment. A mark that overtakes it
	 *  would say that it has arrived. */
	took(bytes: number, gone?: Promise<unknown>): void {
		if (!this.listens) return;
		this.handed += bytes;
		if (!gone) { this.went(bytes); return; }
		const { row } = this;
		void gone.then(() => { if (row === this.row) this.went(bytes); });
	}

	private went(bytes: number): void {
		this.out += bytes;
		if (this.blind) this.arrived = this.out;
		else if (this.out - this.marked.handed >= this.window / 3 || this.now() - this.marked.at >= MARK_EVERY_MS) this.mark();
	}

	/** How much longer than on its quiet moments the line takes now, in ms. */
	late(quiet = this.quiet): number {
		if (!this.trips.length) return 0;
		const oldest = this.marks.length ? this.now() - this.marks[0].at : 0;
		return Math.max(0, Math.max(Math.min(...this.trips), oldest) - quiet);
	}

	/** What an answer takes there and back on a quiet moment, as the line is now. */
	get trip(): number { return this.quiet; }

	/** The same for the voices. */
	voicesLate(): number { return this.late(this.quietForVoices); }

	/** The same for the last answer. When nothing got through for a while everything comes in one go, and the quickest of it
	 *  counts: so this says only that a line is full, and not that it stood still. */
	lastLate(): number { return Math.max(0, (this.moments.at(-1)?.trip ?? 0) - this.quietForVoices); }

	private get quietForVoices(): number { return Math.min(this.quiet, this.quickest + VOICES_SLOWER_AT_MOST_MS); }

	/** For how long nothing at all has come, although an answer is due. On a line that is only full they come late, one after the other. */
	silent(): number {
		if (!this.answered || !this.marks.length) return 0;
		const due = this.marks[0].at + (this.quiet === Infinity ? 0 : this.quiet);
		return Math.max(0, this.now() - Math.max(this.heardAt, due));
	}

	/** Something else came in over this line, so it is not dead. `picture`: how late a piece of a picture was, in ms. */
	heard(picture: number | null = null): void {
		this.heardAt = this.now();
		if (picture === null) return;
		this.othersAt = this.heardAt;
		if (picture > IN_THE_WAY_MS) this.othersLateAt = this.heardAt;
	}

	/** How late the line is now and then without any picture on it. */
	private get uneven(): number { return !this.wordsFirst && this.now() - this.itself.at < UNEVEN_FOR_MS ? this.itself.late : 0; }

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
		if (this.now() - this.marked.at >= (this.out > this.marked.handed || this.full ? MARK_EVERY_MS : QUIET_MARK_EVERY_MS)) this.mark();
		this.look(this.now());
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
		const mark = { id: nextMark++, at, handed: this.out, ahead: this.out - this.arrived, tried };
		this.marks.push(mark);
		this.marked = mark;
		if (this.firstMarkAt === Infinity) this.firstMarkAt = at;
		this.socket.emit('wabidb-ping', { mark: mark.id, fill });
	}

	private readonly onAnswer = (data: unknown): void => {
		const id = (data as { mark?: unknown } | null)?.mark;
		const index = this.marks.findIndex((mark) => mark.id === id);
		if (index < 0) return;
		const mark = this.marks[index], now = this.now(), trip = Math.max(1, now - mark.at), answer = { at: now, trip };
		this.marks.splice(0, index + 1);
		mark.tried?.(trip - this.quietForVoices, now);
		this.answered = true;
		this.readUntil = mark.at;
		this.heard();
		const came = Math.max(0, mark.handed - this.arrived), quiet = !mark.tried && mark.ahead <= 0 && this.othersLateAt < mark.at;
		this.arrived += came;
		this.trips = [...this.trips.slice(-2), trip];
		const before = this.moments.at(-1);
		if (!before || now - before.at >= ONE_MOMENT_MS) this.moments = [...this.moments.slice(1 - MOMENTS), answer];
		else if (trip < before.trip) this.moments[this.moments.length - 1] = { ...answer, at: before.at };
		if (mark.ahead > 0) this.rates = [...this.rates.slice(-4), mark.ahead * 1000 / trip];
		this.noteQuiet(answer, quiet);
		this.noteUneven(trip - this.quiet, quiet && this.othersAt < mark.at, now);

		// Twice as much with each trip until it was too much once, then with care.
		if (this.full && this.late() < EASY_MS + this.uneven) {
			const most = Math.min(LARGEST, this.perSecond * (this.quiet + TO_SPARE_MS) / 1000);
			this.window = Math.max(SMALLEST, Math.min(most, this.window + (this.cutAt === -Infinity ? came : came * 0.15)));
		}
		this.tell();
	};

	/** Whether the answers stay late, one moment after the other. */
	private look(now: number): void {
		const last = this.moments.at(-1), trip = quickestOf(this.moments);
		this.behind = this.moments.length === MOMENTS && now - last!.at < LAST_MOMENT_MS ? Math.max(0, trip - this.quiet - this.uneven) : 0;
		if (this.behind <= TOO_LATE_MS) return;
		this.window = Math.max(SMALLEST, this.window * 0.6);
		this.cutAt = now;
	}

	/** A quicker answer says at once what the line takes. A slower one only when all of them have been as slow for a while,
	 *  and no picture was the reason. */
	private noteQuiet(answer: Answer, alone: boolean): void {
		const { at: now, trip } = answer;
		this.quickest = Math.min(this.quickest, trip);
		if (trip <= this.quiet || !alone) {
			this.quiet = Math.min(this.quiet, trip);
			this.slower = [];
			return;
		}
		this.slower.push(answer);
		if (now - this.slower[0].at < SLOWER_FOR_MS) return;
		const before = this.slower.filter(({ at }) => now - at > SLOWER_FOR_MS / 2), after = this.slower.slice(before.length);
		const slow = quickestOf(before), stays = Math.abs(slow - quickestOf(after)) < AS_SLOW_MS;
		if (stays) {
			this.quiet = Math.min(slow, quickestOf(after), this.quickest + SLOWER_AT_MOST_MS);
			this.cutAt = -Infinity; // the answers were late because of the way, and not because of what was on it
		}
		this.slower = stays ? [] : after;
	}

	/** It was on time, no picture has been on it since, and now it is late: then no picture is to blame. */
	private noteUneven(late: number, alone: boolean, now: number): void {
		if (!alone) this.alone = false;
		else if (late < EASY_MS) this.alone = true;
		else if (this.alone) {
			const most = Math.min(late, AT_MOST_LATE_MS - TOO_LATE_MS);
			if (most >= this.itself.late || now - this.itself.at > UNEVEN_FOR_MS / 10) this.itself = { late: most, at: now };
		}
	}

	/** A new connection knows nothing of the one before. */
	private readonly reset = (): void => {
		Object.assign(this, { row: this.row + 1, handed: 0, out: 0, arrived: 0, window: FIRST, marks: [], marked: { at: -Infinity, handed: 0 }, trips: [], rates: [], moments: [],
			quiet: Infinity, quickest: Infinity, slower: [], itself: { late: 0, at: -Infinity }, alone: false, othersAt: -Infinity, othersLateAt: -Infinity, behind: 0,
			refusedAt: -Infinity, cutAt: -Infinity, firstMarkAt: Infinity, readUntil: -Infinity, heardAt: -Infinity });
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
