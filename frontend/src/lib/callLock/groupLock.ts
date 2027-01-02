/**
 * groupLock.ts: the call of a group, locked from device to device. The locks are those of a call of two (callLock.ts): every device
 * has a key of its own for what it sends, and hands it to each of the others, sealed for that one and signed. What a bigger call
 * needs besides is who has which key while people come and go (RFC 9605, 5.1):
 *
 *  - Somebody comes: the own key takes a step, and only who comes needs a word about it. The others work the step out. What went out
 *    before stays shut for who comes.
 *  - Somebody leaves: a new key, for everybody who stays. A line that drops is often back in a moment, so then it waits a little.
 *
 * Who is in the call the server says, and what the device of each says about itself. Nobody is given a key before they are on the
 * screen as somebody in this call.
 *
 * It is locked, or it is not, and it always says which. A call is open when somebody is in it already who cannot lock it, or when the
 * server is older; into a locked one the server lets nobody like that. Once somebody has shown that they can lock it with this device,
 * it never opens any more, whatever the server says later. An open one locks itself some time after the last of those has left.
 */

import { descriptionText, deviceOf, handOver, helloFits, readWords, takeOver, type CallIdentity, type End, type Hello, type Keys, type KeyWords } from './callKeys';
import type { LockState, LockView, LockWire } from './callLock';
import { Arriving, isBeginning, ReceivingKey, sealPiece, type Piece, type Sender } from './callPieces';
import { bring, generationOf, ownKey, stepped, type Mine, type OwnKey } from './mine';
import { frameKey, nextBaseKey } from './sframe';
import { stableUserPrefix } from '../pictureStreams';

/** What one device says to another about keys. `begins`: how the sounds began that are on their way already. */
export interface GroupWords extends KeyWords { begins?: Piece[] }
/** A connection to the server, for these words: for each connection in the call its own. `first`: somebody among them has never heard
 *  from here. false: it is gone, and nothing was said. */
export interface KeyLine { say(to: Record<string, GroupWords>, first?: boolean): boolean }
/** How long something takes here, in ms. A voice room has other times (roomLock.ts). */
export interface Times {
	/** Whose line has dropped may be back before the others make new keys. */
	readonly back: number;
	/** And so long who has hung up or was sent away. */
	readonly left: number;
	/** The last one who could not lock it has left, and it stays open for so long. */
	readonly quiet: number;
	/** What went out under a key from before may still be on its way for so long. */
	readonly late: number;
}

export interface GroupHost {
	/** null, or a refusal: this device can keep no key. */
	readonly identity: Promise<CallIdentity | null>;
	/** A call of this group was locked on this device before. */
	readonly lockedBefore: boolean;
	/** Done when it can be seen. */
	show(view: LockView): unknown;
	/** This person is in the call. They get no key before this was said, and it is said again and again. */
	here(user: string): void;
	/** The direct connection to them has to end: nobody signed for it, and the call is locked from now on. */
	cut(user: string): void;
	/** They record the call, or have stopped. It came through the lock. */
	recording(user: string, on: boolean): void;
	now?(): number;
}

export const REPEAT_MS = 1_000;
export const AGAIN_MS = 3_000;
export const LATER_MS = 5_000;
const PATIENCE_MS = 15_000;
/** Mostly the key of who comes is here in a moment. So long the sign stays as it was. */
export const MOMENT_MS = 1_500;
/** Nobody waits for who hangs up. And the server keeps the door open for a while (30 seconds) for who could not lock it, so that is longer. */
const TIMES: Times = { back: 5_000, left: 0, quiet: 45_000, late: 5_000 };
/** Somebody else's app says these things, and each costs some work. */
const MOST_WORDS = 8;
const MOST_DEVICES = 512;
const MOST_BEGINS = 4;

/** What a device said about itself to the server: its card, `false` where it can keep no key, null from an app that knows nothing of
 *  locks. true: it has one, which is not here. undefined: nobody has told yet. */
export type Card = string | boolean | null | undefined;

/** A device. Its connection may drop and be another one later: what belongs to its keys stays. */
export interface Theirs {
	readonly end: End;
	/** It was known with other keys. */
	readonly changed: boolean;
	accepted: boolean;
	kept: boolean;
	readonly keys: Map<number, ReceivingKey>;
	/** The first key of each generation that this device was given. The later steps come from there. */
	readonly bases: Map<number, { readonly kid: number; readonly secret: OwnKey['secret'] }>;
	readonly steps: Set<number>;
	newest: number;
	/** From then on nothing counts any more that was locked before the newest key. */
	until: number;
	/** The generation of the own key that it was given last. */
	given: number;
}

/** A connection in the call. */
export interface Member {
	readonly socket: string;
	readonly user: string;
	card: Card;
	device?: Theirs;
	/** Its keys were here before it was clear which device it is, or before that one counted. */
	parked?: Keys;
	since: number;
	askedAt: number;
	toldAt: number;
	words: number;
	records: boolean;
	/** How its sounds began in the open, as long as nobody has said that they may be heard. */
	readonly early: Map<string, Piece>;
	readonly arriving: Arriving;
}

export const cannotLock = ({ card }: Pick<Member, 'card'>): boolean => card === null || card === false;
export const readCard = (raw: unknown): Card => (typeof raw === 'string' || typeof raw === 'boolean' ? raw : null);
const helloIn = (card: Card): Hello | undefined => {
	try { return typeof card === 'string' ? readWords(JSON.parse(card)).hello : undefined; } catch { return undefined; }
};
const readBegins = (raw: unknown): Piece[] => (Array.isArray(raw) ? raw : []).slice(0, MOST_BEGINS)
	.filter((one): one is Piece => Boolean(one) && typeof one === 'object' && one.lock === 1 && isBeginning(one));

export class GroupLock {
	readonly session: string;
	protected readonly times: Times = TIMES;
	/** A locked one may be open later. */
	protected readonly opensAgain: boolean = false;
	protected readonly start: Promise<Mine | null>;
	protected sending: Promise<OwnKey | null>;
	protected made = 0;
	protected readonly members = new Map<string, Member>();
	protected readonly devices = new Map<string, Theirs>();

	protected line: KeyLine | null = null;
	/** Over this line the server has said who is in the call. */
	protected told = false;
	/** And these have come since, and these have left. Something of them may still be on its way. */
	protected readonly fresh = new Set<string>();
	protected readonly gone = new Set<string>();

	/** Why it is open. `somebody`: whoever in the call cannot lock it. */
	protected openFor: 'somebody' | 'no-key-here' | 'older-server' | null = null;
	/** The last of them who has left, and since when nobody in the call is like that. */
	private before: Member | null = null;
	private quietSince: number | null = null;
	/** The sign says that it is open, so it may be. */
	protected openly = false;
	private mayOpen: boolean;
	/** It never opens any more. */
	private fast = false;
	/** With these a direct connection stands that nobody has signed for. */
	private readonly loose = new Set<string>();
	protected over = false;

	/** When to look whether everybody who has the own key is still in the call. */
	protected lookAt: number | null = null;
	protected records = false;
	private readonly recorders = new Set<string>();
	/** How the own sounds began that go out now. */
	protected readonly begins = new Map<string, Piece[]>();
	protected wire: LockWire | null = null;
	private work: Promise<unknown> = Promise.resolve();
	private shown = '';
	private readonly held: (() => void)[] = [];

	/** `me` the way the server writes it for everybody: user-7. */
	constructor(channelId: string, readonly me: string, private readonly host: GroupHost) {
		this.session = `channel:${channelId}`;
		this.mayOpen = !host.lockedBefore;
		this.start = host.identity.then((identity) => bring(this.session, me, identity)).catch(() => null);
		this.sending = this.start.then((mine) => mine && ownKey(this.made));
	}

	protected now(): number { return this.host.now?.() ?? performance.now(); }
	protected get all(): Member[] { return [...this.members.values()]; }
	protected sender({ user, hello }: End): Sender { return { session: this.session, user, device: hello.device }; }

	/** One after the other: each may change what the next one meets. */
	protected next(task: () => unknown): Promise<unknown> {
		return this.work = this.work.then(() => (this.over ? undefined : task())).catch(() => undefined);
	}

	// ---------------------------------------------------------------------------
	// How it is
	// ---------------------------------------------------------------------------

	get view(): LockView {
		const { all } = this;
		if (this.openFor) {
			const state = this.mayOpen ? 'open' : 'ask', one = all.find(cannotLock) ?? this.before;
			if (this.openFor !== 'somebody') return { state, why: this.openFor };
			return { state, why: one?.card === false ? 'no-key-there' : 'older-app', ...(one && { who: one.user }) };
		}
		if (!all.length) return { state: 'alone' };
		const others = all.map((one) => ({ state: this.stateOf(one), who: one.user, since: one.since })), some = others.some(({ state }) => state === 'locked');
		// What the person can answer comes first.
		for (const state of ['new-device', 'left-out', 'missing', 'waiting'] as const) {
			const one = others.find((other) => other.state === state && !(state === 'waiting' && some && this.now() - other.since < MOMENT_MS));
			if (one) return { state, who: one.who };
		}
		const { twice } = this;
		return { state: 'locked', ...(twice && { twice }) };
	}

	protected stateOf(member: Member): LockState {
		const { device, since } = member;
		if (cannotLock(member)) return 'missing'; // the server lets nobody like that into a locked call
		if (device?.changed) return 'left-out';
		if (device && !device.accepted) return 'new-device';
		if (device?.keys.size) return 'locked';
		return this.now() - since >= this.patience ? 'missing' : 'waiting';
	}

	/** Somebody is here, and their key is not: after so long it is not coming any more. */
	protected get patience(): number { return PATIENCE_MS; }

	/** Somebody who is in the call with more than one device. Each of them has the keys, so that is said. */
	private get twice(): string | undefined {
		const seen = new Map<string, Theirs | null>([[this.me, null]]);
		for (const { user, device } of this.members.values()) {
			if (!device) continue;
			if (seen.has(user) && seen.get(user) !== device) return user;
			seen.set(user, device);
		}
		return undefined;
	}

	protected async changed(): Promise<void> {
		const { view } = this, text = JSON.stringify(view);
		if (this.over || text === this.shown) return;
		this.shown = text;
		await this.host.show(view);
	}

	// ---------------------------------------------------------------------------
	// Who is in the call
	// ---------------------------------------------------------------------------

	/** What this device says about itself when it asks to come in. */
	async card(): Promise<string | false> {
		const mine = await this.start;
		return mine ? JSON.stringify({ hello: mine.end.hello }) : false;
	}

	/** A connection to the server, before this device asks over it to come in. */
	arrives(line: KeyLine): void {
		this.line = line;
		this.told = false;
		for (const kept of [this.fresh, this.gone]) kept.clear();
	}

	/** That connection is gone. */
	drops(line: KeyLine): void { if (this.line === line) this.line = null; }

	/** What the server says when it lets this device in: [account, connection, card] of everybody who is there. undefined: it is older and
	 *  does not say it. `open`: somebody was there a moment ago who cannot lock it, and may be back. Done when it is clear whether the
	 *  call is locked, and the sign says so. */
	async with(list: unknown, open = false): Promise<void> {
		await this.next(async () => {
			const mine = await this.start, there = new Set(this.fresh);
			for (const one of Array.isArray(list) ? list : []) {
				if (!Array.isArray(one) || typeof one[0] !== 'string' || typeof one[1] !== 'string' || this.gone.has(one[1]) || this.fresh.has(one[1])) continue;
				if (this.comes(one[0], one[1], readCard(one[2]))) there.add(one[1]);
			}
			if (Array.isArray(list)) for (const one of this.all) if (!there.has(one.socket)) this.goes(one, this.times.back);
			await Promise.all(this.all.map((one) => this.meets(one)));
			this.told = true;
			const why = !mine ? 'no-key-here' : !Array.isArray(list) ? 'older-server' : open || this.all.some(cannotLock) ? 'somebody' : null;
			if (why && !this.fast) await this.opens(why);
			else {
				if (this.lookAt !== null && this.now() >= this.lookAt) await this.look();
				await this.closes();
			}
			this.settle();
			await this.changed();
		});
	}

	/** Somebody has come, or is back: a person, or one more device of theirs. */
	joined(user: string, socket: string, card: unknown): void {
		if (this.over) return;
		this.gone.delete(socket);
		this.fresh.add(socket);
		const member = this.comes(user, socket, readCard(card));
		if (member) void this.next(async () => {
			await this.meets(member);
			await this.give([member]);
			await this.changed();
		});
	}

	/** These connections of theirs have left. `dropped`: only the line is gone, and they may be back in a moment. */
	left(user: string, sockets: readonly string[], dropped = false): void {
		if (this.over) return;
		for (const socket of sockets) {
			const member = this.members.get(socket);
			if (member && member.user !== user) continue;
			this.fresh.delete(socket);
			this.gone.add(socket);
			if (member) this.goes(member, dropped ? this.times.back : this.times.left);
		}
		this.looksWhenDue();
		void this.changed();
	}

	/** undefined: the server says of one connection that it is two people's. */
	protected comes(user: string, socket: string, card: Card): Member | undefined {
		const before = this.members.get(socket), now = this.now();
		if (before) {
			if (before.user !== user) return undefined;
			if (card === undefined || card === before.card || (card === true && typeof before.card === 'string')) return before;
			if ((before.card === undefined || before.card === true) && (card === true || !before.device || before.device.end.hello.call === helloIn(card)?.call)) { before.card = card; return before; }
			this.goes(before, this.times.left); // they have left and come back over the same connection
		}
		const member: Member = {
			socket, user, card, since: now, askedAt: now, toldAt: -Infinity, words: 0, records: false, early: new Map(),
			arriving: new Arriving(() => this.sender(member.device!.end), (kid) => this.keyOf(member, kid), (piece) => this.wire?.pass(piece),
				(on) => this.says(member, on), () => this.now())
		};
		this.members.set(socket, member);
		if (user !== this.me) this.host.here(user);
		return member;
	}

	protected goes(member: Member, wait: number): void {
		this.members.delete(member.socket);
		this.says(member, false);
		if (cannotLock(member)) this.before = member;
		if (member.device) this.lookAt = Math.min(this.lookAt ?? Infinity, this.now() + wait);
	}

	/** Somebody has shown that they can lock it. */
	private canLock(): void { this.fast = !this.opensAgain; }

	/** Which device this is, and whether it is who it says. */
	protected async meets(member: Member, hello = helloIn(member.card)): Promise<void> {
		const mine = await this.start;
		if (!mine || !hello || member.device) return;
		if (hello.call === mine.end.hello.call) { this.members.delete(member.socket); return; } // this device itself, over its line of before
		member.device = await this.device(mine, member.user, hello);
		if (!member.device) return;
		if (this.told && !this.openFor) this.canLock();
		const { parked } = member;
		member.parked = undefined;
		if (parked) await this.takeKeys(member, parked);
	}

	protected async device(mine: Mine, user: string, hello: Hello): Promise<Theirs | undefined> {
		const name = JSON.stringify([user, hello.device, hello.enc, hello.sign, hello.call]), before = this.devices.get(name);
		if (before) return before;
		if (this.devices.size >= MOST_DEVICES || !await helloFits(this.session, user, hello, mine.identity)) return undefined;
		const known = mine.identity.knows(user, deviceOf(hello));
		const device: Theirs = {
			end: { user, hello }, changed: known === 'changed', accepted: known === 'yes' || (known === 'no' && mine.identity.takesNew()), kept: known === 'yes',
			keys: new Map(), bases: new Map(), steps: new Set(), newest: -1, until: Infinity, given: -1
		};
		this.devices.set(name, device);
		return device;
	}

	// ---------------------------------------------------------------------------
	// The own key, and who has it
	// ---------------------------------------------------------------------------

	/** The own key for those of them who do not have it. `asked`: also for the others, and with a word about who this is. */
	protected async give(to: readonly Member[], asked = false): Promise<void> {
		const sending = await this.sending;
		if (!sending || !this.line || !this.told || this.openFor) return;
		const lacks = ({ device }: Member) => device!.given !== generationOf(sending.key.kid);
		const who = to.filter((one) => one.device?.accepted && this.members.get(one.socket) === one && (asked || lacks(one)));
		if (!who.length) return;
		if (!sending.next || !who.some(lacks)) return this.hand(sending, who, who, asked);
		// What has gone out until now is not for who comes now.
		const next = await stepped(sending);
		if (next) await this.hand(next, who, who, asked); else await this.renew(who, asked);
	}

	/** A new key, for everybody who is here now. `comes`: who has heard nothing until now. */
	private async renew(comes: readonly Member[] = [], asked = false): Promise<void> {
		const one = new Map<Theirs, Member>(); // a device that is back may still have its line of before here too
		for (const member of this.members.values()) if (member.device?.accepted && !this.openFor) one.set(member.device, member);
		for (const member of comes) one.set(member.device!, member);
		await this.hand(await ownKey(++this.made), [...one.values()], comes, asked);
	}

	/** What goes out is locked with this key from now on, and they have it before the first piece of that. */
	private async hand(sending: OwnKey, to: readonly Member[], comes: readonly Member[], asked: boolean): Promise<void> {
		const begun = [...this.begins.values()].flat();
		await this.tell(sending, to, (one) => (comes.includes(one) ? begun : []), (one) => asked && comes.includes(one));
		// Also when nobody has heard it: a step that was taken is never taken again, or two pieces would have the same number.
		this.sending = Promise.resolve(sending);
	}

	/** This key for each of them, with how the sounds began that they have missed, and for some with a word about who this is. */
	protected async tell(key: OwnKey, to: readonly Member[], missed: (one: Member) => readonly Piece[], introduced: (one: Member) => boolean): Promise<void> {
		const mine = (await this.start)!, { line } = this, { kid } = key.key;
		const words = await Promise.all(to.map(async (one): Promise<[Member, GroupWords] | null> => {
			try {
				const keys = await handOver(this.session, mine.end, [one.device!.end], kid, key.secret, mine.identity);
				const begins = await Promise.all(missed(one).map((piece) => sealPiece(piece, this.sender(mine.end), key, this.records)));
				return [one, { ...(introduced(one) && { hello: mine.end.hello }), keys, ...(begins.length && { begins }) }];
			} catch { return null; } // nothing can be locked for this one, and the others are not to suffer for it
		})), ready = words.filter((one) => one !== null), first = ready.some(([{ device }]) => device!.given < 0);
		if (ready.length && this.line === line && line?.say(Object.fromEntries(ready.map(([{ socket }, said]) => [socket, said])), first)) {
			for (const [one] of ready) { one.device!.given = generationOf(kid); one.toldAt = this.now(); }
		}
	}

	/** Somebody has left, and has not come back: then what goes out from now on is not for them. */
	protected async look(): Promise<void> {
		this.lookAt = null;
		const sending = await this.sending;
		if (sending && this.outside(generationOf(sending.key.kid))) await this.renew();
	}

	/** Somebody has the own key of this generation and is not here. */
	protected outside(generation: number): boolean {
		const here = new Set(this.all.map(({ device }) => device));
		return [...this.devices.values()].some((device) => device.given === generation && !here.has(device));
	}

	protected looksWhenDue(): void { if (this.line && this.told && this.lookAt !== null && this.now() >= this.lookAt) void this.next(() => this.look()); }

	// ---------------------------------------------------------------------------
	// Their keys
	// ---------------------------------------------------------------------------

	/** What another device in the call says to this one. The server writes on it whose it is, and over which connection it came, as it
	 *  does on every piece. */
	heard(userId: string, socket: string, raw: unknown, _card?: unknown): void {
		const member = this.over || this.gone.has(socket) ? undefined : this.comes(stableUserPrefix(userId), socket, undefined);
		if (!member || member.words >= MOST_WORDS) return;
		const words = readWords(raw), begins = readBegins((raw as GroupWords | null)?.begins);
		member.words++;
		void this.next(async () => {
			if (words.hello) await this.meets(member, words.hello);
			if (words.keys) await this.takeKeys(member, words.keys);
			for (const piece of begins) member.arriving.came({ ...piece, sessionId: this.session, userId, senderSocket: socket });
			if (words.ask && this.now() - member.toldAt >= REPEAT_MS) await this.give([member], true);
			else if (words.hello) await this.give([member]);
			await this.changed();
		}).finally(() => { member.words--; });
	}

	protected async takeKeys(member: Member, keys: Keys): Promise<void> {
		const mine = await this.start, { device } = member, generation = generationOf(keys.kid);
		if (!mine) return;
		if (!device?.accepted) { if (!device?.changed) member.parked = keys; return; }
		if (generation <= device.newest) return; // it is here, or is one from before
		const secret = await takeOver(this.session, device.end, mine.end, mine.pair, keys, mine.identity);
		if (!secret) return;
		device.bases.set(generation, { kid: keys.kid, secret });
		device.keys.set(keys.kid, new ReceivingKey(await frameKey(secret, keys.kid, 'decrypt')));
		device.newest = generation;
		device.until = this.now() + this.times.late;
		if (!device.kept) {
			device.kept = true;
			await mine.identity.keep(device.end.user, deviceOf(device.end.hello)).catch(() => undefined);
		}
		this.keyCame(device);
		// In an open call nobody hands out a key. So to them it is locked, and then it is for this device as well.
		if (this.openFor && this.mayClose()) await this.closes();
	}

	/** Whether what goes on openly here can be locked as soon as somebody else does it. */
	protected mayClose(): boolean { return true; }

	private keyCame(device: Theirs): void { for (const member of this.members.values()) if (member.device === device) member.arriving.look(); }

	private keyOf({ device }: Member, kid: number): ReceivingKey | null | undefined {
		if (!device || device.newest < 0) return undefined;
		const key = device.keys.get(kid), generation = generationOf(kid), base = device.bases.get(generation);
		if (key) return key;
		if (!base) return generation > device.newest ? undefined : null;
		if (kid < base.kid) return null; // from before this device was here
		if (!device.steps.has(kid)) {
			device.steps.add(kid);
			void this.workOut(device, base, kid);
		}
		return undefined;
	}

	/** Which step it is stands in the open on a piece, so it is a guess until the piece opens. Nothing gives way to such a key. */
	private async workOut(device: Theirs, base: { kid: number; secret: OwnKey['secret'] }, kid: number): Promise<void> {
		let { secret } = base;
		for (let at = base.kid; at < kid; at++) secret = await nextBaseKey(secret);
		const key = await frameKey(secret, kid, 'decrypt');
		if (!device.bases.has(generationOf(kid))) return;
		device.keys.set(kid, new ReceivingKey(key));
		this.keyCame(device);
	}

	/** What was locked before their newest key is too old by now, and who has left may still have that key. */
	protected retire(device: Theirs): void {
		if (this.now() < device.until) return;
		device.until = Infinity;
		for (const generation of device.bases.keys()) if (generation < device.newest) device.bases.delete(generation);
		for (const kid of device.keys.keys()) if (generationOf(kid) < device.newest) device.keys.delete(kid);
	}

	// ---------------------------------------------------------------------------
	// What goes out and comes in
	// ---------------------------------------------------------------------------

	attach(wire: LockWire): void {
		if (this.over) return;
		this.wire = wire;
		for (const { arriving } of this.members.values()) arriving.again();
	}

	detach(wire: LockWire): void { if (this.wire === wire) this.wire = null; }

	/** What may go out of this: the piece under lock, as it is, or nothing. */
	outgoing(piece: Piece): Piece | Promise<Piece | null> | null {
		if (isBeginning(piece)) {
			const sound = piece.source === 'screen' ? 'screen' : 'voice';
			this.begins.set(sound, [...(piece.seq ? (this.begins.get(sound) ?? []).slice(0, 1) : []), piece]);
		}
		if (this.openly) return piece;
		return this.openFor ? null : this.sealed(piece);
	}

	protected async sealed(piece: Piece): Promise<Piece | null> {
		try {
			const mine = await this.start, sending = await this.sending;
			if (!mine || !sending) return null;
			this.goesOut(piece, sending);
			return await sealPiece(piece, this.sender(mine.end), sending, this.records);
		} catch { return null; }
	}

	/** This piece goes out now, under this key. */
	protected goesOut(_piece: Piece, _sending: OwnKey): void {}

	/** Everything that comes in for this call. The server writes on it who sent it. */
	came(piece: Piece): void {
		const socket = String(piece.senderSocket ?? '');
		if (this.over || this.gone.has(socket)) return;
		if (piece.lock) {
			if (typeof piece.lock === 'object') return; // words of a call of two
			// The server keeps how a sound began for whoever comes later, also when that one has hung up. So nobody is here because of it,
			// and it is not missed: it comes once more with the key.
			if (!isBeginning(piece) || this.members.has(socket)) this.comes(stableUserPrefix(String(piece.userId)), socket, undefined)?.arriving.came(piece);
		} else if (this.openly) this.wire?.pass(piece);
		else if ((this.openFor || this.opensAgain) && isBeginning(piece)) this.members.get(socket)?.early.set(`${piece.source === 'screen'} ${piece.seq ?? 0}`, piece);
	}

	/** Every half a second. */
	tick(): void {
		if (this.over) return;
		const now = this.now(), { all } = this;
		// Whoever has a key stands on the screen, whatever else the page has heard of them.
		for (const { user, arriving } of all) { if (user !== this.me) this.host.here(user); arriving.look(); }
		for (const device of this.devices.values()) this.retire(device);
		if (!this.line || !this.told) return;
		this.looksWhenDue();
		if (this.openFor === 'somebody') {
			this.quietSince = all.some(cannotLock) ? null : this.quietSince ?? now;
			if (this.quietSince !== null && now - this.quietSince >= this.times.quiet) void this.next(() => { if (!this.all.some(cannotLock)) return this.closes(); });
		}
		if (!this.openFor) void this.ask(all.filter((one) => this.misses(one, now)));
		void this.changed();
	}

	/** Something of theirs is not here, or cannot be read. */
	protected misses(member: Member, now: number): boolean {
		const { device, askedAt, arriving, since } = member;
		if (cannotLock(member) || (device && !device.accepted)) return false;
		if (!device?.keys.size) return now - askedAt >= (now - since >= this.patience ? LATER_MS : AGAIN_MS);
		const lost = arriving.waitsSince;
		return lost !== null && now - lost >= REPEAT_MS && now - askedAt >= AGAIN_MS;
	}

	private async ask(who: readonly Member[]): Promise<void> {
		for (const one of who) one.askedAt = this.now();
		const mine = await this.start;
		if (who.length && mine) this.line?.say(Object.fromEntries(who.map(({ socket }) => [socket, { hello: mine.end.hello, ask: 1 }])));
	}

	// ---------------------------------------------------------------------------
	// Open and locked
	// ---------------------------------------------------------------------------

	protected async opens(why: 'somebody' | 'no-key-here' | 'older-server'): Promise<void> {
		this.openFor = why;
		this.quietSince = null;
		await this.changed();
		this.goOpen();
	}

	private goOpen(): void {
		if (!this.openFor || !this.mayOpen || this.openly || this.over) return;
		this.openly = true;
		for (const { early } of this.members.values()) { for (const piece of early.values()) this.wire?.pass(piece); early.clear(); }
		this.wire?.beginAnew();
		this.settle();
	}

	/** Everybody can lock it: so it is locked from now on, until its end. */
	protected async closes(): Promise<void> {
		if (!await this.start) return;
		const wasOpen = this.openFor !== null;
		for (const user of this.loose) this.host.cut(user);
		this.loose.clear();
		this.openFor = null;
		this.openly = false;
		if (wasOpen || this.all.some(({ device }) => device)) this.canLock();
		if (wasOpen) this.begins.clear();
		await this.give(this.all);
		if (wasOpen) this.wire?.beginAnew();
		this.settle();
		await this.changed();
	}

	// ---------------------------------------------------------------------------
	// What the person can do about it
	// ---------------------------------------------------------------------------

	talkAnyway(): void {
		this.mayOpen = true;
		void this.changed().then(() => this.goOpen());
	}

	tryAgain(): void {
		const late = this.all.filter((one) => this.stateOf(one) === 'missing' && !cannotLock(one));
		for (const one of late) one.since = this.now();
		void this.ask(late);
		void this.changed();
	}

	/** The new device that the sign names counts from now on. */
	accept(): void {
		const { state, who } = this.view;
		if (state !== 'new-device') return;
		const their = this.all.filter(({ user, device }) => user === who && device && !device.changed && !device.accepted);
		for (const { device } of their) device!.accepted = true;
		void this.next(async () => {
			for (const one of their) {
				const { parked } = one;
				one.parked = undefined;
				if (parked) await this.takeKeys(one, parked);
			}
			await this.give(their);
			await this.changed();
		});
	}

	/** This device records the call, or has stopped. It stands in everything that goes out from now on, and is said at once. */
	recordsNow(on: boolean): void {
		if (on === this.records) return;
		this.records = on;
		this.saysRecords();
	}
	protected saysRecords(): void { this.wire?.send({ sessionId: this.session, kind: 'video', seq: 0, payload: '', ended: true, here: 'yes' }); }

	private says(member: Member, records: boolean): void {
		if (member.records === records) return;
		member.records = records;
		const { user } = member, now = records || this.all.some((one) => one.user === user && one.records);
		if (now === this.recorders.has(user)) return;
		if (now) this.recorders.add(user); else this.recorders.delete(user);
		this.host.recording(user, now);
	}

	end(): void {
		for (const member of this.all) this.says(member, false); // where a page breaks off, nobody says that it has stopped
		this.over = true;
		this.wire = this.line = null;
		this.settle();
	}

	// ---------------------------------------------------------------------------
	// From device to device
	// ---------------------------------------------------------------------------

	/** A description of this end of a connection to somebody in the call, signed for them. `what`: the message it goes in. */
	async signed<Description extends object>(what: string, description: Description, to: string): Promise<Description> {
		const mine = await this.start, { records } = this, plain: Description = JSON.parse(JSON.stringify(description)); // as the other end gets it
		if (!mine) return { ...plain, lock: { none: 1 } };
		const sig = await mine.identity.sign(descriptionText(this.session, mine.end, `${what} to ${to}`, plain, records));
		return { ...plain, lock: { hello: mine.end.hello, ...(records && { records: 1 }), sig } };
	}

	/** Whether this description of their end may be used. Otherwise there is no connection of its own to them, and the call goes on through
	 *  the server. Waits until it is clear who is in the call, and while the person here is asked. */
	async takes(what: string, description: object, user: string): Promise<boolean> {
		const { lock, ...plain } = description as { lock?: unknown }, { hello } = readWords(lock);
		const { sig, records } = (lock ?? {}) as { sig?: unknown; records?: unknown };
		const mine = await this.start;
		await this.work;
		while (!this.over && (!this.told || (this.openFor && !this.mayOpen))) await new Promise<void>((done) => this.held.push(done));
		if (!mine || !hello) {
			// Nobody has signed for it. That does in an open call, and only from somebody who cannot.
			const may = !this.over && this.openly && (this.openFor !== 'somebody' || this.all.some((one) => one.user === user && cannotLock(one)));
			if (may) this.loose.add(user);
			return may;
		}
		await this.introduced(user);
		const member = this.all.find((one) => one.user === user && one.device?.accepted && one.device.end.hello.call === hello.call);
		if (!member || typeof sig !== 'string') return false;
		const { end } = member.device!, text = descriptionText(this.session, end, `${what} to ${this.me}`, plain, Boolean(records));
		if (!await mine.identity.verify(end.hello.sign, text, sig) || this.over || this.members.get(member.socket) !== member) return false;
		this.says(member, Boolean(records));
		return true;
	}

	/** Done when it is known which devices of theirs are here. In the call of a group that is so from the start. */
	protected introduced(_user: string): Promise<void> { return Promise.resolve(); }

	private settle(): void { for (const done of this.held.splice(0)) done(); }
}
