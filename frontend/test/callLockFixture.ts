/**
 * callLockFixture.ts: the app (callCoreFixture.ts) in a call or a voice room with people who are made up but have real locks
 * (callLock/testGroup.ts, testRoom.ts), and what the server does between them. For tests only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn } from 'bun:test';
import { FixturePeer, keys, settle, speak, type FixtureSocket } from './callCoreFixture';
import type { Piece } from '../src/lib/callLock/callPieces';
import { LockedWire } from '../src/lib/callLock/lockedWire';
import { device, settled } from '../src/lib/callLock/testCall';
import { GROUP, Person, type Group } from '../src/lib/callLock/testGroup';

/** What speak() makes the app send. */
export const MINE = btoa('\x01\x02\x03');
export const overTheWire = <Words>(words: Words): Words => JSON.parse(JSON.stringify(words ?? null));
/** Until the app and the keys have nothing to do any more. */
export const quiet = async (): Promise<void> => { for (let turn = 0; turn < 4; turn++) { await settle(); await settled(); } };
/** Something that is there only after a while, for the app or for the keys. */
export async function until(there: () => unknown): Promise<void> {
	for (let turn = 0; turn < 400 && !there(); turn++) { await settle(); await settled(); }
	expect(there()).toBeTruthy();
}
export async function says(): Promise<void> { speak(); await quiet(); }

/** The app's own place among them: for the others it is somebody with a card, and the server writes down what goes to it. What comes for
 *  it from them goes into `lock`, and out over the connection as the words of the real server. */
export abstract class App extends Person {
	socketOfIt!: FixtureSocket;
	constructor(group: Group) {
		super(group, 'user-1', 'older');
		this.down = (piece) => this.socketOfIt.receive('wabidb-media', piece);
	}

	/** From now on the app has this connection. */
	over(socket: FixtureSocket): FixtureSocket {
		this.socketOfIt = socket;
		const emit = socket.emit.bind(socket);
		socket.emit = (event, data) => {
			if (this.letsIn.includes(event)) socket.sent.push([event, data]); else emit(event, data); // the fixture's own answer knows nothing of locks
			if (socket.connected) this.asks(event, overTheWire(data), socket);
			return socket;
		};
		return socket;
	}
	protected readonly letsIn: readonly string[] = [];

	protected asks(event: string, data: any, { id }: FixtureSocket): void {
		const { group } = this;
		if (event === 'call-keys') group.say(data.to, this, data.card === 1);
		if (event === 'wabidb-media' && data.sessionId === GROUP) group.pass(data, this);
		if (event === 'join-wabidb-call') queueMicrotask(() => { for (const piece of group.kept.values()) if (piece.senderSocket !== id) this.hears(piece); });
	}

	get sent(): any[] { return this.socketOfIt.all('wabidb-media').filter(({ sessionId }) => sessionId === GROUP); }
	get voice(): any[] { return this.sent.filter(({ kind }) => kind === 'audio'); }
}

/** What came out of a lock here, for the app's own relay. */
export let heard: Piece[] = [];
export const voices = (): string[] => heard.filter(({ payload }) => payload).map(({ userId, payload }) => `${userId} ${atob(payload!)}`);
const wires = new Set<LockedWire>();
/** Somebody who is made up, in this call from now on. */
export async function comes(group: Group, user: string, identity?: 'older' | null): Promise<Person> {
	const one = group.person(user, identity === undefined ? await device(`of ${user}`) : identity);
	await one.enters();
	if (one.lock) wires.add(one.wire);
	await quiet();
	return one;
}

let every: ReturnType<typeof spyOn<typeof globalThis, 'setInterval'>>, later = 0, group: Group | null = null;
/** They all have the clock of the app. */
export function share(one: Group): void {
	Object.defineProperty(one, 'now', { get: () => performance.now() });
	group = one;
}
/** So much later, the app and the others look how it is. All of them do so every half a second. */
export async function tick(ms = 0): Promise<void> {
	later += ms;
	for (const [run, each] of [...every.mock.calls]) if (each === 500) (run as () => void)();
	for (const { lock } of group?.people ?? []) lock?.tick();
	await quiet();
}

const pass = LockedWire.prototype.pass, passes = spyOn(LockedWire.prototype, 'pass');
/** For every test of a file. `after`: how the app ends its calls. */
export function lockedApp(after: () => unknown): void {
	let clock: ReturnType<typeof spyOn<Performance, 'now'>>;
	beforeAll(() => { passes.mockImplementation(function (this: LockedWire, piece: Piece) { if (!wires.has(this)) heard.push(piece); pass.call(this, piece); }); });
	afterAll(() => { passes.mockRestore(); });
	beforeEach(async () => {
		keys.device = await device('mine');
		heard = [];
		later = 0;
		const now = performance.now.bind(performance);
		every = spyOn(globalThis, 'setInterval');
		clock = spyOn(performance, 'now').mockImplementation(() => now() + later);
	});
	afterEach(async () => {
		await after();
		group = null;
		wires.clear();
		FixturePeer.all = [];
		keys.device = null;
		every.mockRestore();
		clock.mockRestore();
	});
}
