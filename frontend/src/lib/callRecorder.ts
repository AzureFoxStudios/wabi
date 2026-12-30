/**
 * When a call recording runs, pauses and ends. The rule above all: nothing is recorded while the
 * others can't see who records. So a recording starts only after the server has said that the sign is
 * up, and the sign comes down only after the recorder has stopped.
 *
 * No browser and no stores in here: `callRecording.ts` puts in the real parts, the test puts in its own.
 */
import type { CallRecordingScope } from './callRecordingPresence';

/** The call a recording belongs to. */
export interface RecordedCall {
	/** The same for as long as it is the same call. In voice rooms it survives a move to another room. */
	key: string;
	scope: CallRecordingScope;
	/** The group, for a group call. */
	channelId?: string;
	/** The voice rooms that are heard, and so recorded. */
	rooms: string[];
}

export interface RecorderSession<Saved> {
	/** The people in this call, in these rooms, see the sign now. Nobody else may be taken in. */
	told(call: RecordedCall): void;
	pause(): void;
	resume(): void;
	/** Stops taking anything in, at once. */
	halt(): void;
	/** After `halt`: writes the files out. */
	finish(): Promise<Saved>;
	/** Stops and keeps nothing. */
	discard(): void;
}

export interface RecorderParts<Options, Saved> {
	call(): RecordedCall | null;
	connected(): boolean;
	/**
	 * Puts the sign up for everybody in the call, or takes it down. Rejects unless the server confirms it.
	 * Gives back the voice rooms whose people were told, where the server names them.
	 */
	sign(on: RecordedCall | null, recordingId: string): Promise<string[] | void>;
	open(options: Options, call: RecordedCall): Promise<RecorderSession<Saved>>;
	now(): number;
	newId(): string;
}

export type RecorderPhase = 'idle' | 'starting' | 'recording' | 'paused' | 'saving';
/** Why it ended without anybody pressing Stop. */
export type RecorderEnd = 'call-ended' | 'sign-refused';

/**
 * The server keeps the sign up for 90 seconds after the connection of the one who records is lost
 * (RECORDING_SIGN_OUTLIVES_CONNECTION_MS). The recording goes on for less than that.
 */
export const SIGN_LASTS_MS = 60_000;
/** How long the app may take to get back into the call once it is connected again. */
const BACK_IN_CALL_MS = 30_000;
const ASK_AGAIN_MS = 2_000;
/** For a room that stays closed. */
const ASK_SELDOM_MS = 30_000;

/** Thrown by a start that Stop or the end of the call overtook. Nothing was recorded. */
export class RecordingCancelled extends Error {}
/** Thrown by `sign`: the server says that this person is not in the call. */
export class NotInCall extends Error {}

interface Run<Options, Saved> {
	id: string;
	options: Options;
	call: RecordedCall;
	/** Since when the server hasn't taken this person into one of the rooms. It is not recorded, and is asked for again. */
	shortSince: number | null;
	session: RecorderSession<Saved> | null;
	/** When the connection was lost; the sign has to be confirmed again after that. */
	lostAt: number | null;
	backAt: number | null;
	paused: boolean;
	pausedAt: number;
	asking: boolean;
	askedAt: number;
	recordedMs: number;
	since: number;
}

export function createCallRecorder<Options, Saved>(parts: RecorderParts<Options, Saved>, tell: {
	phase(phase: RecorderPhase): void;
	/** It ended by itself: what was recorded is being saved. */
	ended(why: RecorderEnd, saved: Promise<Saved | null>): void;
}) {
	let run: Run<Options, Saved> | null = null;
	let signs: Promise<unknown> = Promise.resolve();

	/** One after the other, so that taking an old sign down can never take a new one with it. */
	function sign(on: RecordedCall | null, id: string): Promise<string[] | void> {
		const next = signs.then(() => parts.sign(on, id));
		signs = next.catch(() => undefined);
		return next;
	}
	const signOff = (id: string) => void sign(null, id).catch(() => undefined);

	function pause(it: Run<Options, Saved>): void {
		if (it.paused) return;
		it.paused = true;
		it.pausedAt = parts.now();
		it.recordedMs += it.pausedAt - it.since;
		it.session?.pause();
		tell.phase('paused');
	}

	function goOn(it: Run<Options, Saved>): void {
		if (!it.paused) return;
		it.paused = false;
		it.since = parts.now();
		it.session?.resume();
		tell.phase('recording');
	}

	async function start(options: Options): Promise<void> {
		if (run) throw new Error('A call recording is already active.');
		const call = parts.call();
		if (!call) throw new Error('Join a call before starting a recording.');
		const it: Run<Options, Saved> = { id: parts.newId(), options, call, shortSince: null, session: null, lostAt: null, backAt: null, paused: false, pausedAt: 0, asking: false, askedAt: 0, recordedMs: 0, since: 0 };
		run = it;
		tell.phase('starting');
		try {
			const told = only(call, await sign(call, it.id));
			it.shortSince = told === call ? null : parts.now();
			if (run !== it || parts.call()?.key !== call.key) throw new RecordingCancelled('Stopped before it began.');
			const session = await parts.open(options, told);
			if (run !== it) { session.discard(); throw new RecordingCancelled('Stopped before it began.'); }
			it.session = session;
			it.since = parts.now();
			tell.phase('recording');
			look();
		} catch (error) {
			signOff(it.id);
			if (run === it) { run = null; tell.phase('idle'); }
			throw error;
		}
	}

	/** Null when nothing had been recorded yet. */
	async function stop(): Promise<Saved | null> {
		const it = run;
		if (!it) return null;
		run = null;
		if (!it.session) { tell.phase('idle'); return null; } // its start sees this, and takes the sign down
		it.session.halt();
		signOff(it.id);
		tell.phase('saving');
		try { return await it.session.finish(); }
		finally { if (!run) tell.phase('idle'); }
	}

	function end(why: RecorderEnd): void { tell.ended(why, stop()); }

	function askAgain(it: Run<Options, Saved>, call: RecordedCall): void {
		if (it.asking || parts.now() - it.askedAt < ASK_AGAIN_MS) return;
		it.asking = true;
		it.askedAt = parts.now();
		sign(call, it.id).then((rooms) => {
			it.asking = false;
			if (run !== it) return;
			const told = only(call, rooms);
			it.shortSince = told === call ? null : sameRooms(it.call, call) ? it.shortSince ?? parts.now() : parts.now();
			it.call = call;
			it.session?.told(told);
			it.lostAt = it.backAt = null;
			look(); // it may have changed again meanwhile
			if (run === it && it.lostAt === null && sameRooms(it.call, parts.call())) goOn(it);
		}, (error) => {
			it.asking = false;
			// Rooms and groups are joined again after a lost connection. The server never takes up a direct call again.
			if (run === it && it.session && call.scope === 'direct' && error instanceof NotInCall) end('sign-refused');
		});
	}

	/** Call it whenever something about the call or the connection may have changed, and once a second. */
	function look(): void {
		const it = run;
		if (!it) return;
		const now = parts.now(), call = parts.call(), connected = parts.connected();
		const same = call?.key === it.call.key;
		if (!connected && it.lostAt === null) { it.lostAt = now; it.askedAt = 0; }
		if (!connected) it.backAt = null;
		else if (it.lostAt !== null) it.backAt ??= now;

		if (it.lostAt === null) {
			if (!same) return end('call-ended');
			if (it.session && !sameRooms(it.call, call)) {
				// The people in a room that is new here have not been told yet.
				if (call!.rooms.some((room) => !it.call.rooms.includes(room))) pause(it);
				askAgain(it, call!);
				if (it.paused && now - it.pausedAt >= BACK_IN_CALL_MS) end('sign-refused');
			} else if (it.session && it.shortSince !== null && now - it.askedAt >= (now - it.shortSince < BACK_IN_CALL_MS ? ASK_AGAIN_MS : ASK_SELDOM_MS)) askAgain(it, call!);
			return;
		}
		if (!it.session) return; // the start is waiting for the server and hears for itself
		if (now - it.lostAt >= SIGN_LASTS_MS) {
			pause(it);
			if (!call) return end('call-ended');
		}
		if (!connected) return;
		if (same) askAgain(it, call!);
		if (now - it.backAt! >= BACK_IN_CALL_MS) end(same ? 'sign-refused' : 'call-ended');
	}

	return {
		start, stop, look,
		busy: () => run !== null,
		/** Without the pauses. */
		elapsedMs: () => run?.session ? run.recordedMs + (run.paused ? 0 : parts.now() - run.since) : 0
	};
}

/** The call itself, or with only those of its rooms whose people were told. */
function only(call: RecordedCall, told: string[] | void): RecordedCall {
	const rooms = told ? call.rooms.filter((room) => told.includes(room)) : call.rooms;
	return rooms.length === call.rooms.length ? call : { ...call, rooms };
}

function sameRooms(a: RecordedCall, b: RecordedCall | null): boolean {
	return b !== null && a.rooms.length === b.rooms.length && a.rooms.every((room) => b.rooms.includes(room));
}
