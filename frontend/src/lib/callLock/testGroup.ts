// Several people in the call of a group, and a server between them that does with their messages whatever a test wants. For tests only.
import { fromBase64 } from './bytes';
import type { CallIdentity } from './callKeys';
import type { LockView } from './callLock';
import { isBeginning, type Piece } from './callPieces';
import { GroupLock, type GroupHost, type KeyLine } from './groupLock';
import { LockedWire } from './lockedWire';
import { readHeader } from './sframe';
import { settled } from './testCall';

export const GROUP = 'channel:trip';
const copy = <One>(one: One): One => (one === undefined ? one : JSON.parse(JSON.stringify(one)));

/** Somebody in it, with one device. Without a lock: an app from before. */
export class Person {
	readonly heard: Piece[] = [];
	readonly views: LockView[] = [];
	/** What happened, one after the other: who was shown, and which device was given a key. */
	readonly diary: string[] = [];
	readonly records: [string, boolean][] = [];
	readonly cut: string[] = [];
	readonly lock?: GroupLock;
	card: string | false | null = null;
	begun = 0;
	socket = '';
	online = false;
	wire!: LockedWire;
	line: KeyLine | null = null;
	down: (piece: any) => void = () => {};

	/** `drawing`: how long it takes until a sign can be seen. */
	constructor(readonly group: Group, readonly user: string, readonly identity: CallIdentity | null | 'older', { lockedBefore = false, drawing = (): unknown => undefined } = {}) {
		if (identity !== 'older') this.lock = group.lock(user, {
			identity: Promise.resolve(identity), lockedBefore, now: () => group.now,
			show: (view) => { this.views.push(view); return drawing(); },
			here: (who) => { if (!this.diary.includes(`sees ${who}`)) this.diary.push(`sees ${who}`); },
			cut: (who) => { this.cut.push(who); },
			recording: (who, on) => { this.records.push([who, on]); }
		});
	}

	get state(): string { return this.lock!.view.state; }
	/** What of somebody's voice and words came out here. */
	get words(): string[] { return this.heard.filter((piece) => piece.payload).map((piece) => atob(piece.payload!)); }

	send(piece: Partial<Piece>): void {
		const whole = { sessionId: GROUP, userId: this.user.slice(5), kind: 'audio', seq: 9, ...piece };
		if (this.lock) this.wire.emit('wabidb-media', whole); else this.group.pass(whole, this);
	}
	says(text: string): void { this.send({ payload: btoa(text) }); }

	/** Comes in, or comes back over another connection. `told`: what the server says then, if it is not the truth. `meanwhile`: what
	 *  happens until that is here. */
	async enters({ socket = `${this.user}/${++this.group.sockets}`, told = (list: any[]): any => list, open = false, meanwhile = async (): Promise<unknown> => undefined } = {}): Promise<void> {
		const { group, lock } = this;
		this.socket = socket;
		this.online = true;
		this.line = group.line(this);
		lock?.arrives(this.line);
		if (lock) this.card = await lock.card();
		const there = [...group.inside], list = copy(there.map(([at, one]) => [one.user, at, group.about(one)]));
		for (const [, one] of there) if (one !== this) one.lock?.joined(this.user, socket, group.about(this));
		group.inside.set(socket, this);
		if (lock) {
			await meanwhile();
			await lock.with(copy(told(list)), open);
			this.listens();
		}
		for (const piece of group.kept.values()) if (piece.senderSocket !== socket) this.hears(piece);
		group.entered(this);
	}

	/** Its relay begins. */
	listens(): void {
		const { socket } = this, listeners = new Set<(piece: Piece) => void>();
		const under = { id: socket, connected: true, on: (_: string, one: any) => listeners.add(one), off: (_: string, one: any) => listeners.delete(one), emit: (_: string, piece: any) => this.group.pass(piece, this) };
		this.wire = new LockedWire(under, this.lock!, () => { this.begun++; });
		this.down = (piece) => { for (const one of [...listeners]) one(copy(piece)); };
		this.wire.on('wabidb-media', (piece: Piece) => this.heard.push(piece));
	}
	hears(piece: any): void { if (this.lock) this.down(piece); else this.heard.push(copy(piece)); }

	/** Hangs up, or loses the line. What it has of keys it keeps. */
	leaves(dropped = false): void {
		const { group, socket, user } = this;
		group.inside.delete(socket);
		this.online = false;
		if (dropped) for (const name of [...group.kept.keys()]) if (group.kept.get(name).senderSocket === socket) group.kept.delete(name);
		if (dropped && this.line) this.lock?.drops(this.line);
		for (const one of group.inside.values()) one.lock?.left(user, [socket], dropped);
	}
}

export class Group {
	now = 0;
	sockets = 0;
	/** Who is in the call, by connection. */
	readonly inside = new Map<string, Person>();
	readonly people: Person[] = [];
	/** How sounds began: the server keeps that for whoever comes, until the connection is gone. */
	readonly kept = new Map<string, any>();
	/** Everything that went through the server: pieces, and words about keys. */
	readonly pieces: any[] = [];
	readonly said: { from: Person; to: string; words: any }[] = [];
	/** Numbers under a key that came twice. Never one. */
	readonly twice: string[] = [];
	private readonly numbers = new Set<string>();
	/** What the server makes of them on the way from one to another; null: it keeps them. */
	passes: (piece: any, from: Person, to: Person) => any = (piece) => piece;
	speaks: (words: any, from: Person, to: Person) => any = (words) => words;

	// What is different in a voice room (testRoom.ts).
	lock(user: string, host: GroupHost): GroupLock { return new GroupLock('trip', user, host); }
	line(of: Person): KeyLine {
		const line: KeyLine = { say: (to, first) => { if (of.line !== line || !of.online) return false; this.say(to, of, first); return true; } };
		return line;
	}
	/** What the others are told about the device of this one. */
	about(one: Person): unknown { return one.card; }
	entered(_one: Person): void {}
	protected reach(to: Person, from: Person, words: any, _first?: boolean): void { to.lock?.heard(from.user.slice(5), from.socket, words); }

	person(user: string, identity: CallIdentity | null | 'older', how?: ConstructorParameters<typeof Person>[3]): Person {
		const one = new Person(this, user, identity, how);
		this.people.push(one);
		return one;
	}

	private counts({ lock, payload }: Piece, from: Person): void {
		const header = lock && readHeader(fromBase64(typeof lock === 'string' ? lock : payload!)!);
		if (!header) return;
		const name = `${this.people.indexOf(from)} ${header.kid} ${header.counter}`;
		if (this.numbers.has(name)) this.twice.push(name); else this.numbers.add(name);
	}

	pass(data: any, from: Person): void {
		const piece = copy({ ...data, userId: from.user.slice(5), senderSocket: from.socket });
		this.pieces.push(piece);
		this.counts(piece, from);
		if (isBeginning(piece)) this.kept.set(`${from.socket} ${piece.source} ${piece.seq}`, piece);
		for (const to of this.inside.values()) {
			const passed = to === from ? null : this.passes(copy(piece), from, to);
			if (passed) to.hears(passed);
		}
	}

	say(to: Record<string, any>, from: Person, first?: boolean): void {
		for (const [socket, words] of Object.entries(copy(to))) {
			this.said.push({ from, to: socket, words });
			for (const piece of words.begins ?? []) this.counts(piece, from);
			if (words.keys) from.diary.push(`gives ${this.inside.get(socket)?.user}`);
			const other = this.inside.get(socket), passed = other && this.speaks(words, from, other);
			if (passed) this.reach(other, from, copy(passed), first);
		}
	}

	/** Time passes, half a second at a time. */
	async wait(ms: number): Promise<void> {
		for (let gone = 0; gone < ms; gone += 500) {
			this.now += 500;
			for (const { lock } of this.people) lock?.tick();
			await settled();
		}
	}
}
