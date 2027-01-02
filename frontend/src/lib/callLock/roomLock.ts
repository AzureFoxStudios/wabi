/**
 * roomLock.ts: a voice room, locked from device to device. It is the lock of a group's call (groupLock.ts), and does some things in
 * another way, because in a room people come and go all the time, there may be a hundred of them, and most of them only listen:
 *
 *  - It may open again. Somebody comes in who cannot lock it: then the sign says so, and then everybody speaks openly, until a while
 *    after the last of those has left. In a room people want to hear each other first of all, so nobody is asked.
 *  - Who is here, and whether their device can lock, stands in the list of people. The cards are far more than that, so whoever hands
 *    out a key asks for the ones that it needs.
 *  - Only who sends hands out a key, and before the first piece goes out: for sound and pictures to everybody, for words about pictures
 *    to whoever shows some. So nobody waits for the key of somebody who is silent.
 *  - Keys go over the same line as the voice. So they go in small portions, and as the line has room for them.
 *  - Somebody leaves: the new key waits a little for others who leave too. Then it goes round, and it counts once everybody has it. Until
 *    then the one from before does, and nobody's voice stops for it.
 */

import type { End, Hello } from './callKeys';
import type { LockState } from './callLock';
import { isBeginning, type Piece } from './callPieces';
import { AGAIN_MS, cannotLock, GroupLock, LATER_MS, MOMENT_MS, readCard, type Card, type KeyLine, type Member, type Theirs, type Times } from './groupLock';
import { generationOf, ownKey, stepped, type Mine, type OwnKey } from './mine';
import { stableUserPrefix } from '../pictureStreams';

/** The connection to the server, for a room. With words for somebody who has never heard from here it puts the card of this device. */
export interface RoomLine extends KeyLine {
	/** The cards of these connections are needed. They come to `cards`. */
	wants(of: readonly string[]): void;
	/** So many bytes may go now, and no voice waits for them. */
	hasRoom(bytes: number): boolean;
}

/** A key from before counts until the new one has gone round, and that takes its time with many people. */
const TIMES: Times = { back: 10_000, left: 10_000, quiet: 10_000, late: 60_000 };
/** After so long without a piece the next one is a first one again. Until then whoever comes gets the key at once. */
const SILENT_MS = 30_000;
/** Words about pictures are for whoever has shown one in this time. */
const SHOWN_MS = 60_000;
/** Keys in one message, and about what one of them is. */
const PORTION = 3;
const KEY_BYTES = 500;
/** One portion in this time goes out on any line: a voice that nobody can open is worth nothing. */
const LEAST_MS = 500;
/** So much longer it takes for each who is here, with their card, on the weakest line. */
const EACH_MS = 250;
/** A new key goes round for a quarter of the time at most. */
const RESTS = 3;
/** And it counts after so long, whoever has not got it: for the first who got it the one from before is over soon (`late`). */
const LONGEST_MS = 45_000;
/** So many cards at once are 10 KB. */
const CARDS = 16;
/** A first word waits until they have the key, but no longer than this. */
const HOLDS_MS = 2_000;
/** What was locked before the newest key may still be on its way for so long after something has come under that. */
const LATE_MS = 5_000;
/** Who has left is forgotten then. Their page begins with a new lock when it is back later (callLocks.ts). */
const FORGET_MS = 600_000;

/** What a room has to know of a connection besides. */
interface About {
	/** Before or after the key of now was used for the first time (`order`). */
	came: number;
	/** Its card was asked for at this moment. `wanted`: it has to be, for what waits for it or because it may be another one now. */
	wantedAt: number;
	wanted: boolean;
	/** Since when it is needed, and not here or not theirs. */
	needsSince: number | null;
	/** The generation of the own key that it was to get last over this line, and when. */
	tried: number;
	triedAt: number;
	spokeAt: number;
	showedAt: number;
	/** Since when something of theirs cannot be opened here, and when that was so for the last time. */
	lacksSince: number | null;
	lacksAt: number;
}

const soundOf = ({ source }: Piece): string => (source === 'screen' ? 'screen' : 'voice');

export class RoomLock extends GroupLock {
	protected override readonly times = TIMES;
	protected override readonly opensAgain = true;
	protected declare line: RoomLine | null;
	private readonly about = new WeakMap<Member, About>();
	private order = 0;

	/** When something for everybody went out: sound, pictures, or that this device records. And when anything did. */
	private spokeAt = -Infinity;
	private wroteAt = -Infinity;
	/** A first piece, and what comes behind it, waits for the keys. */
	private holding: { readonly since: number; readonly over: Promise<void>; readonly done: () => void; looked: boolean } | null = null;

	private current = 0;
	/** When something went out under the key of now, in the step of now, for the first time (`order`). */
	private usedAt = Infinity;
	/** The next key, while it goes round. */
	private coming: OwnKey | null = null;
	private readonly round = { began: 0, took: 0, ended: -Infinity };
	/** Somebody who is forgotten has the key of now. */
	private stale = false;
	private serving = false;
	private again = false;
	private portionAt = -Infinity;
	/** More is to be handed out, and the line has no room for it. */
	private full = false;
	/** Cards were asked for, and the answer is not here. */
	private cardsAt: number | null = null;
	private curious: (() => void)[] = [];
	/** They cannot read what comes from here, and say so. */
	private readonly asking = new Set<Member>();
	/** Under which key each of the own sounds began, and who has that. */
	private readonly begun = new Map<string, { readonly kid: number; readonly has: Set<Theirs> }>();
	private readonly goneAt = new Map<Theirs, number>();
	private readonly forgotten = new Set<string>();

	private of(member: Member): About {
		let about = this.about.get(member);
		if (!about) this.about.set(member, about = { came: ++this.order, wantedAt: -Infinity, wanted: false, needsSince: null, tried: -1, triedAt: -Infinity, spokeAt: 0, showedAt: -Infinity, lacksSince: null, lacksAt: 0 });
		return about;
	}

	// ---------------------------------------------------------------------------
	// How it is
	// ---------------------------------------------------------------------------

	/** Who is silent lacks nothing. */
	protected override stateOf(member: Member): LockState {
		const { device } = member, { needsSince, lacksSince } = this.of(member), since = lacksSince ?? needsSince;
		const lacks = since !== null && this.now() - since >= MOMENT_MS;
		return lacks || device?.keys.size || (device && !device.accepted) ? super.stateOf(member) : 'locked';
	}

	protected override get patience(): number { return Math.max(super.patience, this.asksAfter); }

	/** Whoever hands out keys knows who has none. So nobody asks in the middle of that, or a hundred people would do it at once. */
	private get asksAfter(): number { return LEAST_MS + this.members.size * EACH_MS; }

	private notice(member: Member, now: number): void {
		const about = this.of(member), { missesSince } = member.arriving;
		if (missesSince !== null) {
			if (about.lacksSince === null) member.since = about.lacksSince = missesSince;
			about.lacksAt = now;
		} else if (about.lacksSince !== null && now - about.lacksAt >= AGAIN_MS) about.lacksSince = null;
		if (member.device || !this.speaks) about.needsSince = null;
	}

	protected override misses(member: Member, now: number): boolean {
		const { device, askedAt } = member, { lacksSince } = this.of(member), after = this.asksAfter;
		if ((device && !device.accepted) || lacksSince === null) return false;
		return now - lacksSince >= after && now - askedAt >= Math.max(AGAIN_MS, after);
	}

	// ---------------------------------------------------------------------------
	// Who is here
	// ---------------------------------------------------------------------------

	override arrives(line: RoomLine): void {
		super.arrives(line);
		this.cardsAt = null;
		for (const one of this.all) Object.assign(this.of(one), { wantedAt: -Infinity, tried: -1, triedAt: -Infinity });
	}

	/** The whole list, as the server sends it now and then: [account, connection, whether it can lock]. */
	roster(list: readonly (readonly [user: string, socket: string, can: unknown])[]): void {
		const there = new Set(list.map(([, socket]) => socket));
		for (const [user, socket, can] of list) {
			const before = this.members.get(socket);
			if (before?.user !== user || before.card === undefined || cannotLock(before) !== cannotLock({ card: readCard(can) })) this.joined(user, socket, can);
		}
		for (const one of this.all) if (!there.has(one.socket)) this.left(one.user, [one.socket]);
	}

	override joined(user: string, socket: string, card: unknown): void {
		if (this.over) return;
		this.gone.delete(socket);
		this.fresh.add(socket);
		const before = this.members.get(socket), member = this.comes(user, socket, readCard(card));
		if (!member) return;
		if (member === before && typeof member.card === 'string') Object.assign(this.of(member), { wanted: true, wantedAt: -Infinity }); // they came in once more, maybe with another card
		void this.next(async () => {
			await this.meets(member);
			if (!this.told || this.members.get(socket) !== member) return;
			if (cannotLock(member)) { if (!this.openFor) await this.opens('somebody'); }
			// Who comes now knows nothing of somebody who has left, and would hear nobody.
			else if (member !== before && this.mayClose()) await this.closes();
			this.serve();
			await this.changed();
		});
	}

	protected override comes(user: string, socket: string, card: Card): Member | undefined {
		const member = super.comes(user, socket, card);
		if (member) this.of(member); // from now on it is here
		return member;
	}

	protected override async meets(member: Member, hello?: Hello): Promise<void> {
		await super.meets(member, hello);
		if (member.device) member.arriving.look(); // its key may be here already, from another line
	}

	/** Who has left. `sure`: not somebody who is back with a device that nobody has told about yet, because it may be the same one. */
	private absent(sure: boolean): (device: Theirs) => boolean {
		const here = new Set(this.all.map(({ device }) => device)), unknown = new Set(this.all.filter((one) => sure && !one.device && !cannotLock(one)).map(({ user }) => user));
		return (device) => !here.has(device) && !unknown.has(device.end.user);
	}

	protected override outside(generation: number, sure = true): boolean {
		const absent = this.absent(sure);
		return [...this.devices.values()].some((device) => device.given === generation && absent(device));
	}

	protected override goes(member: Member, wait: number): void {
		this.asking.delete(member);
		super.goes(member, wait);
	}

	/** The cards that were asked for, by connection. Who has none here is left out. */
	cards(found: unknown): void {
		if (this.over) return;
		this.cardsAt = null;
		void this.next(async () => {
			await Promise.all(Object.entries(found ?? {}).map(([socket, card]) => {
				const before = typeof card === 'string' ? this.members.get(socket) : undefined, member = before && this.comes(before.user, socket, card);
				if (member) this.of(member).wanted = false;
				return member && this.meets(member);
			}));
			this.wakes();
			this.serve();
			await this.changed();
		});
	}

	/** `card`: the server puts it beside words from somebody who was never heard here. */
	override heard(userId: string, socket: string, raw: unknown, card?: unknown): void {
		const member = typeof card !== 'string' || this.over || this.gone.has(socket) ? undefined : this.comes(stableUserPrefix(userId), socket, card);
		if (member) void this.next(() => this.meets(member));
		super.heard(userId, socket, raw);
	}

	/** Who has left long ago. What they said cannot be played once more: their lock is over, and its name stays. */
	private forget(now: number): void {
		const absent = this.absent(true);
		for (const [name, device] of this.devices) {
			if (!absent(device)) { this.goneAt.delete(device); continue; }
			const since = this.goneAt.get(device) ?? now;
			this.goneAt.set(device, since);
			if (now - since < FORGET_MS) continue;
			this.goneAt.delete(device);
			this.devices.delete(name);
			this.forgotten.add(device.end.hello.call);
			this.stale ||= device.given === this.current;
		}
	}

	protected override device(mine: Mine, user: End['user'], hello: Hello): Promise<Theirs | undefined> {
		return this.forgotten.has(hello.call) ? Promise.resolve(undefined) : super.device(mine, user, hello);
	}

	/** A connection of its own with somebody in the room: then it has to be known which devices of theirs are here. */
	protected override async introduced(user: string): Promise<void> {
		const unknown = () => this.all.filter((one) => one.user === user && !one.device && !cannotLock(one)), until = this.now() + AGAIN_MS;
		for (const one of unknown()) this.of(one).wanted = true;
		this.serve();
		while (!this.over && this.now() < until && unknown().length) await new Promise<void>((done) => this.curious.push(done));
	}
	private wakes(): void { for (const done of this.curious.splice(0)) done(); }

	/** A new device counts from the yes on, as if it came only now: what was said before is not for it. */
	override accept(): void {
		for (const one of this.all) if (one.device && !one.device.accepted) this.of(one).came = ++this.order;
		super.accept();
	}

	// ---------------------------------------------------------------------------
	// The own key, and who gets it
	// ---------------------------------------------------------------------------

	override outgoing(piece: Piece): Piece | Promise<Piece | null> | null {
		const now = this.now(), forAll = Boolean(piece.payload) || this.records || piece.here !== undefined, before = forAll ? this.spokeAt : this.wroteAt;
		if (isBeginning(piece) && !piece.seq) this.begun.delete(soundOf(piece));
		if (forAll) this.spokeAt = now;
		this.wroteAt = now;
		if (!this.openFor) {
			if (now - before >= SILENT_MS) this.hold();
			this.serve();
		}
		return super.outgoing(piece);
	}

	protected override async sealed(piece: Piece): Promise<Piece | null> {
		await this.holding?.over;
		return super.sealed(piece);
	}

	protected override goesOut(piece: Piece, { key: { kid } }: OwnKey): void {
		if (this.usedAt === Infinity) this.usedAt = ++this.order;
		const sound = soundOf(piece);
		if (isBeginning(piece) && !this.begun.has(sound)) this.begun.set(sound, { kid, has: new Set([...this.devices.values()].filter(({ given }) => given === generationOf(kid))) });
	}

	private hold(): void {
		this.release();
		let done = (): void => {};
		const over = new Promise<void>((resolve) => { done = resolve; });
		this.holding = { since: this.now(), over, done, looked: false };
	}
	private release(): void {
		this.holding?.done();
		this.holding = null;
	}

	private get speaks(): boolean { return this.now() - this.wroteAt < SILENT_MS; }

	/** Who needs the own key: for whom something goes out now, and who cannot read what did. */
	private audience(): Member[] {
		const now = this.now(), forAll = now - this.spokeAt < SILENT_MS, { speaks } = this;
		return this.all.filter((one) => forAll || this.asking.has(one) || (speaks && now - this.of(one).showedAt < SHOWN_MS));
	}

	/** Nobody gets a key only because they are here. */
	protected override async give(to: readonly Member[], asked = false): Promise<void> {
		if (asked) for (const one of to) this.asking.add(one);
		this.serve();
	}

	private serve(): void {
		this.again = true;
		if (this.serving || this.over) return;
		this.serving = true;
		void this.next(async () => {
			this.again = this.full = false;
			if (await this.portion()) this.again = true;
		}).finally(() => {
			this.serving = false;
			if (this.again) this.serve();
		});
	}

	/** The line may have room again. */
	goesOn(): void { if (this.full) this.serve(); }

	/** The next few of them. true: there may be more to do at once. */
	private async portion(): Promise<boolean> {
		const sending = await this.sending, { line, told } = this, locked = Boolean(sending && !this.openFor), who = locked ? this.audience() : [];
		if (line && told) this.fetch(line, who);
		if (!sending || !locked || !line || !told) { this.release(); return false; }
		if (this.holding && !this.holding.looked) {
			// Nobody is in the middle of a word of this device. So a new key counts at once.
			this.holding.looked = true;
			if (this.hasLeft()) {
				this.lookAt = null;
				this.counts(this.coming && !this.outside(generationOf(this.coming.key.kid)) ? this.coming : await ownKey(++this.made));
				return true;
			}
		}
		const { coming } = this, key = coming ?? sending, generation = generationOf(key.key.kid), now = this.now();
		const lack = who.filter((one) => one.device?.accepted && (this.asking.has(one) || one.device.given !== generation));
		// Whoever can read what goes out now can read the next as well. Nobody waits for one who cannot be told.
		if (coming && (now - this.round.began >= LONGEST_MS || !lack.some((one) => one.device!.given === this.current && this.of(one).tried !== generation))) {
			this.counts(coming);
			return true;
		}
		const due = lack.filter((one) => { const { tried, triedAt } = this.of(one); return tried !== generation || now - triedAt >= AGAIN_MS; });
		if (!due.length) { if (this.cardsAt === null) this.release(); return false; }
		this.full = now - this.portionAt < LEAST_MS && !line.hasRoom(PORTION * KEY_BYTES);
		if (this.full) { this.release(); return false; }
		// Who cannot read it first, then who the next key waits for, then who has spoken last.
		const rank = (one: Member) => (this.asking.has(one) ? 2 : 0) + (one.device!.given === this.current ? 1 : 0);
		const next = due.sort((a, b) => rank(b) - rank(a) || this.of(b).spokeAt - this.of(a).spokeAt).slice(0, PORTION);
		if (!coming && next.some((one) => this.of(one).came > this.usedAt)) {
			// What has gone out until now is not for who comes now.
			const step = await stepped(sending);
			if (step) this.counts(step); else this.goesRound(await ownKey(++this.made));
			return true;
		}
		this.portionAt = now;
		for (const one of next) Object.assign(this.of(one), { tried: generation, triedAt: now });
		// Who was never told anything gets the card of this device from the server.
		await this.tell(key, next, (one) => this.missed(one, key.key.kid), (one) => this.asking.has(one) && one.device!.given >= 0);
		for (const one of next) {
			this.asking.delete(one);
			if (one.device!.given === generation) for (const { has } of this.begun.values()) has.add(one.device!);
		}
		return true;
	}

	/** How the own sounds began that this one cannot read: under a key from before it was given any. */
	private missed(one: Member, kid: number): Piece[] {
		return [...this.begun].flatMap(([sound, begun]) => (this.asking.has(one) || (begun.kid !== kid && !begun.has.has(one.device!)) ? this.begins.get(sound) ?? [] : []));
	}

	private counts(key: OwnKey): void {
		const generation = generationOf(key.key.kid);
		if (key === this.coming) Object.assign(this.round, { took: this.now() - this.round.began, ended: this.now() });
		if (generation !== this.current) this.stale = false;
		this.coming = null;
		this.current = generation;
		this.usedAt = Infinity;
		this.sending = Promise.resolve(key);
	}

	private goesRound(key: OwnKey): void {
		this.coming = key;
		this.round.began = this.now();
	}

	/** The cards that are needed and not here, some at a time. */
	private fetch(line: RoomLine, who: readonly Member[]): void {
		const now = this.now();
		if (this.cardsAt !== null) return;
		const of = [...this.all.filter((one) => this.of(one).wanted), ...who.filter((one) => !one.device && typeof one.card !== 'string' && !cannotLock(one) && !this.of(one).wanted)]
			.filter((one) => now - this.of(one).wantedAt >= AGAIN_MS).slice(0, CARDS);
		if (!of.length) return;
		for (const one of of) {
			const about = this.of(one);
			if (!one.device && who.includes(one) && about.needsSince === null) one.since = about.needsSince = now;
			Object.assign(about, { wantedAt: now, wanted: false });
		}
		this.cardsAt = now;
		line.wants(of.map(({ socket }) => socket));
	}

	private hasLeft(): boolean { return this.stale || this.outside(this.current); }

	/** Somebody has left with the key of now, a while ago. Who is silent makes a new one before the next word. */
	protected override async look(): Promise<void> {
		if (this.coming || !this.speaks) return;
		const left = this.hasLeft();
		this.lookAt = !left && this.outside(this.current, false) ? this.now() + AGAIN_MS : null;
		if (!left) return;
		this.goesRound(await ownKey(++this.made));
		this.serve();
	}

	protected override looksWhenDue(): void {
		const { took, ended } = this.round;
		if (this.line && this.told && !this.openFor && this.lookAt !== null && this.now() >= Math.max(this.lookAt, ended + RESTS * took)) void this.next(() => this.look());
	}

	// ---------------------------------------------------------------------------
	// What comes in, and the time
	// ---------------------------------------------------------------------------

	override came(piece: Piece): void {
		super.came(piece);
		const member = piece.payload ? this.members.get(String(piece.senderSocket ?? '')) : undefined;
		if (!member) return;
		const about = this.of(member);
		about[piece.kind === 'video' ? 'showedAt' : 'spokeAt'] = this.now();
		// Somebody is back over another line. Their key is here, and nobody has told that it is theirs.
		if (piece.lock && !member.device && typeof member.card !== 'string' && !about.wanted) { about.wanted = true; this.serve(); }
	}

	/** Their key from before counts on while the new one goes round there, and is over when something has come under that. */
	protected override retire(device: Theirs): void {
		if (device.until !== Infinity && [...device.keys].some(([kid, { used }]) => used && generationOf(kid) === device.newest)) device.until = Math.min(device.until, this.now() + LATE_MS);
		super.retire(device);
	}

	override tick(): void {
		if (this.over) return;
		const now = this.now();
		if (this.holding && now - this.holding.since >= HOLDS_MS) this.release();
		if (this.cardsAt !== null && now - this.cardsAt >= AGAIN_MS) this.cardsAt = null;
		for (const member of this.all) this.notice(member, now);
		this.forget(now);
		this.wakes();
		if (this.records && !this.openFor && now - this.spokeAt >= LATER_MS) this.saysRecords(); // who comes while nothing else goes out has to read it too
		super.tick();
		this.serve();
	}

	// ---------------------------------------------------------------------------
	// Open and locked
	// ---------------------------------------------------------------------------

	protected override mayClose(): boolean { return this.openFor === 'somebody' && !this.all.some(cannotLock); }

	protected override async closes(): Promise<void> {
		if (this.openFor) {
			this.begun.clear();
			this.spokeAt = this.wroteAt = -Infinity; // the next word is a first one
		}
		await super.closes();
	}

	override end(): void {
		super.end();
		this.release();
		this.wakes();
	}
}
