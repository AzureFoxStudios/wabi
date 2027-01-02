/**
 * A file straight from one device to another, over a WebRTC data channel.
 *
 * The server passes on the offer, the answer and a few short words, and sees what is in them: who
 * offers whom how much, and how the two devices can be reached. In a private chat the name is not
 * among it (`nameless`); it goes from device to device with the file.
 *
 * Nothing connects before the other person accepts. Offer and answer leave when every way to reach
 * this device is known: the server drops what overtakes an offer, and the other person takes their time.
 * Once the two are connected the server is not needed any more, so everything after that is said there.
 * The one who offered the file speaks first, and the other one only answers (see `attach`).
 *
 * A file that has arrived stays with its row (`kept`) until it is safe on this device.
 */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { onAuthSessionCleared } from './authSession';
import { isDetachedWindow } from './detachedSession';
import { livePresenceForUser } from './dmPresentation';
import {
	activeTransfers,
	incomingFileOffers,
	isOpen,
	isTerminalStatus,
	sameNetworkOnly,
	transferHistory,
	transfersTab,
	transferSize,
	type FileTransfer,
	type IncomingFileOffer,
	type TransferNote,
	type TransferPerson,
	type TransferStatus
} from './fileTransfers';
import { addStub, openRightPanel } from './layoutStoreRightPanel';
import { hasPeerConnection } from './mediaCapabilities';
import { gathered } from './peerConnectionReady';
import { users } from './presenceIdentity';
import { withoutPlace } from './privacy/photoPlace';
import { getServerUrl } from './serverUrl';
import { isAndroidApp, openAndroidShareSheet } from './share/androidShare';
import type { User } from './socket-types';
import { connected, socket } from './socketConnectionState';
import { expressionScope } from './stickers/preferences';
import { toast, type ToastHandle } from './toast';
import { acceptsWithoutAsking, transferSettings } from './transferSettings';
import { buildRTCConfig, getStunServers, getTurnConfig, prefetchTurnCredentials } from './turnConfig';
import { saveToComputer } from './workspaces/fileExport';
import { exportFileName } from './workspaces/fileExportCore';

export { incomingFileOffers, transferHistory };

const CHUNK_SIZE = 64 * 1024;
/** With more than this waiting to leave, the next piece is not read yet. */
const LINE_FULL = 8 * CHUNK_SIZE;
/** Received pieces are handed over in blocks of 16 MB: a browser can keep those on disk. */
const CHUNKS_PER_BLOCK = 256;
/** People need time to look. After that nobody waits any longer. */
const ANSWER_LIMIT_MS = 10 * 60_000;
const CONNECT_LIMIT_MS = 45_000;
/** Somebody away for this long has left; a page that loads again is back sooner. */
const GONE_MS = 30_000;
/** How long an ended row stays in the list it ran in. */
const ENDED_STAYS_MS = 10_000;
/** What the server is told instead of a name it should not see. */
const NAMELESS = 'file';
/** Somebody can send more than a person can look at, by hand or by a program. This page stays usable all the same. */
const MOST_AT_ONCE = 100;
const MOST_FROM_ONE = 50;
const LONGEST_NAME = 255;
const LONGEST_SDP = 64 * 1024;
/** Ways to reach somebody that wait for their description, and how long one of them may be. */
const MOST_WAYS = 50;
const LONGEST_WAY = 4 * 1024;
/** Files a browser was asked to save stay for a second try, but no more of them than this. */
const KEPT_AT_MOST = 1024 ** 3;

const NOT_WHOLE: TransferNote = { key: 'transfer.why_not_whole' };

/** What travels where the server expects an answer. `by` tells the devices of one person apart. */
type Answer =
	| { type: 'answer'; sdp: string; by?: string }
	| { type: 'declined'; by?: string }
	/** The one who was asked could not connect, or took the sender for gone. Nobody said no. */
	| { type: 'unreachable'; by?: string }
	/** The sender took it back, or has not waited any longer. */
	| { type: 'withdrawn' }
	/** The person has answered on the device `by`: the offer is gone from their others. */
	| { type: 'settled'; by?: string };

/** One transfer on this device, from the first word to the last. */
interface Run {
	id: string;
	way: FileTransfer['direction'];
	person: TransferPerson;
	scope: string;
	name: string;
	size: number;
	/** What is being sent. */
	file?: File;
	pc: RTCPeerConnection | null;
	dc: RTCDataChannel | null;
	/** There is neither STUN nor a relay: it works in one network only. */
	near: boolean;
	/** Bytes that left or arrived. */
	moved: number;
	/** The offer has left this device, or the answer is ready to. */
	out: boolean;
	/** The device that answered. */
	by?: string;
	answered: boolean;
	open: boolean;
	/** The other side can take it. */
	ready: boolean;
	/** It has one of the places: only so many move at once. */
	placed: boolean;
	/** It has none, and both sides know. */
	waiting: boolean;
	paused: boolean;
	/** The last piece has left; the other side says when it is there. */
	sent: boolean;
	over: boolean;
	late: RTCIceCandidateInit[];
	chunks: ArrayBuffer[];
	blocks: Blob[];
	speed: { at: number; bytes: number }[];
	limit?: ReturnType<typeof setTimeout>;
	/** Ends the sleep of the one who sends. */
	wake?: () => void;
}

const runs = new Map<string, Run>();
/** The line on screen that says an offer has come, or a file that is not saved yet. It goes when that does. */
const announced = new Map<string, ToastHandle>();
/** Offers made on this device, also those that are over. */
const mine = new Set<string>();

const named = (key: string, person: TransferPerson): TransferNote => ({ key, values: { name: person.name } });
/** The end of a long name says what kind of file it is. */
const nameHere = (name: string): string => exportFileName(name.slice(-LONGEST_NAME));
const full = (list: { person: TransferPerson }[], { id }: TransferPerson): boolean => list.length >= MOST_AT_ONCE || list.filter(({ person }) => person.id === id).length >= MOST_FROM_ONE;

function change(id: string, now: Partial<FileTransfer>): void {
	activeTransfers.update((rows) => rows.map((row) => (row.id === id ? { ...row, ...now } : row)));
}
const rowOf = (id: string): FileTransfer | undefined => get(activeTransfers).find((row) => row.id === id) ?? get(transferHistory).find(({ transfer }) => transfer.id === id)?.transfer;
/** "plan.txt: It did not arrive whole …" */
const about = ({ fileName, note }: Pick<FileTransfer, 'fileName' | 'note'>): string => `${fileName || get(_)('messages.file')}: ${get(_)(note!.key, { values: note!.values })}`;
function hush(id: string): void {
	announced.get(id)?.dismiss();
	announced.delete(id);
}

function begin(what: Pick<Run, 'id' | 'way' | 'person' | 'name' | 'size' | 'file' | 'by'>, row: Pick<FileTransfer, 'status' | 'source'>): Run {
	const run: Run = {
		...what, scope: get(expressionScope), pc: null, dc: null, near: false, moved: 0, out: false, answered: false,
		open: false, ready: what.way === 'receive', placed: false, waiting: false, paused: false, sent: false, over: false, late: [], chunks: [], blocks: [], speed: []
	};
	const { id, way, person, name, size } = run;
	runs.set(id, run);
	activeTransfers.update((rows) => [...rows, {
		id, fileName: name, fileSize: size, transferredBytes: 0, person, direction: way, progress: 0,
		totalChunks: Math.ceil(size / CHUNK_SIZE), completedChunks: 0, ...row
	}]);
	return run;
}

/** To the other side through the server. False when this device has no line to it, or to another one by now. */
function say(to: { id: string; person: TransferPerson; scope: string }, event: 'p2p-offer' | 'p2p-answer' | 'p2p-ice-candidate', content: object): boolean {
	const line = get(socket);
	if (!line?.connected || to.scope !== get(expressionScope)) return false;
	line.emit(event, { transferId: to.id, targetId: to.person.id, ...content });
	return true;
}
const reply = (to: Parameters<typeof say>[0], answer: Answer): boolean => say(to, 'p2p-answer', { answer });

/** How it ended here, as long as the sender may still wait to hear it. */
const lastWords = new Map<string, Parameters<typeof say>[0] & { answer: Answer; at: number }>();
/** The last word about an offer. It can get lost with the line, so it is said again on the next one until they confirm it. */
function sayLast({ id, person, scope }: Parameters<typeof say>[0], answer: Answer): void {
	lastWords.set(id, { id, person, scope, answer, at: Date.now() });
	for (const [old, { at }] of lastWords) if (Date.now() - at >= ANSWER_LIMIT_MS || lastWords.size > MOST_AT_ONCE) lastWords.delete(old);
	reply({ id, person, scope }, answer);
}

/** To the other side directly. False when the two are not connected. */
function tell(run: Run, action: 'here' | 'ready' | 'wait' | 'pause' | 'resume' | 'cancel' | 'received' | 'broken'): boolean {
	if (!run.open || run.dc?.readyState !== 'open') return false;
	run.dc.send(JSON.stringify({ type: 'transfer-control', action, transferId: run.id }));
	return true;
}

/** Nobody waits for ever. */
function limit(run: Run, ms: number, over: () => void): void {
	clearTimeout(run.limit);
	run.limit = setTimeout(over, ms);
}
/** They did not answer. */
function giveUp(run: Run, note: TransferNote): void {
	reply(run, { type: 'withdrawn' });
	finish(run, 'failed', note);
}
/** The two devices do not find each other. The sender would go on waiting for the answer, so they hear it. */
function noWay(run: Run): void {
	if (run.over) return;
	if (run.way === 'receive') sayLast(run, { type: 'unreachable', by: run.by });
	// Before both have looked for a way, nothing is known about their networks.
	const looked = run.way === 'send' ? run.answered : run.out;
	finish(run, 'failed', run.near && looked ? named(run.way === 'send' ? 'transfer.no_way_upload' : 'transfer.no_way', run.person) : { key: 'direct_dm.problem.connect_failed' });
}

// ---- who is there while somebody has to answer

/** An offer lives in the page that made it and in the one that got it, so it goes with either. */
interface Wait {
	person: TransferPerson;
	here: boolean;
	left: () => void;
	/** Says it again, when it is mine. */
	again?: () => void;
	timer?: ReturnType<typeof setTimeout>;
}
const waits = new Map<string, Wait>();
const isHere = ({ id }: TransferPerson): boolean => livePresenceForUser({ id } as User, get(users), true) !== 'offline';

function waitFor(id: string, what: Omit<Wait, 'here'>): void {
	waitNoMore(id);
	const wait: Wait = { ...what, here: isHere(what.person) };
	waits.set(id, wait);
	if (wait.again && !wait.here) wait.timer = setTimeout(wait.left, GONE_MS);
}
function waitNoMore(id: string): void {
	clearTimeout(waits.get(id)?.timer);
	waits.delete(id);
}

/** They went or came back: mine is said again when they are back, theirs counts once they say it again. */
users.subscribe(() => {
	// Without a line of its own this device cannot tell who is there.
	if (!get(connected)) return;
	for (const wait of waits.values()) {
		const here = isHere(wait.person);
		if (here === wait.here) continue;
		wait.here = here;
		if (here && !wait.again) continue;
		clearTimeout(wait.timer);
		if (here) wait.again?.();
		else wait.timer = setTimeout(wait.left, GONE_MS);
	}
});

/** A new line to the server. What was said last may have got lost with the old one, and a server that was restarted knows no offer any more. */
let heard: unknown;
socket.subscribe((next) => {
	if (next === heard) return;
	heard = next;
	// Its first word once it knows this device: said earlier, an offer would have no name on it.
	next?.on?.('init', () => {
		for (const wait of waits.values()) wait.again?.();
		for (const run of runs.values()) if (run.way === 'receive' && run.out && !run.open) sayYes(run);
		for (const last of lastWords.values()) if (Date.now() - last.at < ANSWER_LIMIT_MS) reply(last, last.answer);
	});
});

/** On another server, or as somebody else, there is nobody to answer. What is connected goes on. */
expressionScope.subscribe((scope) => {
	if (!scope) return;
	// What came a moment before this device knew who it is belongs here.
	for (const offer of get(incomingFileOffers)) if ((offer.scope ||= scope) !== scope) unlist(offer.id);
	for (const run of [...runs.values()]) if ((run.scope ||= scope) !== scope && !run.open) finish(run, 'cancelled');
});

// ---- how it ends

/**
 * Hangs up. After a last word of ours the other side does that, so the word cannot be cut off; when
 * they do not, we do it five seconds later.
 */
function hangUp(run: Run, afterWord = false): void {
	const { pc, dc } = run;
	run.pc = run.dc = null;
	if (pc) pc.onconnectionstatechange = pc.onicecandidate = pc.ondatachannel = null;
	if (dc) dc.onopen = dc.onmessage = dc.onclose = dc.onerror = null;
	const close = () => {
		clearTimeout(late);
		dc?.close();
		pc?.close();
	};
	const late = setTimeout(close, 5_000);
	if (afterWord && dc?.readyState === 'open') dc.onclose = dc.onerror = close;
	else close();
}

/** Nothing of the file or the connection is kept. */
function end(run: Run, afterWord = false): void {
	run.over = true;
	runs.delete(run.id);
	waitNoMore(run.id);
	clearTimeout(run.limit);
	run.wake?.();
	hangUp(run, afterWord);
	run.chunks = [];
	run.blocks = [];
	fillPlaces();
}

function finish(run: Run, status: Extract<TransferStatus, 'complete' | 'failed' | 'cancelled'>, note?: TransferNote, afterWord = false): void {
	if (run.over) return;
	end(run, afterWord);
	change(run.id, { ...moved(run), status, note, speedBytesPerSec: undefined, ...(status === 'complete' ? { source: undefined } : {}) });
	const row = get(activeTransfers).find(({ id }) => id === run.id);
	if (row) fileAway(row);
}

/** Into the history, and out of the running ones a little later. */
function fileAway(transfer: FileTransfer): void {
	const { id } = transfer;
	transferHistory.update((entries) => [{ transfer, completedAt: Date.now() }, ...entries].slice(0, 200));
	setTimeout(() => activeTransfers.update((rows) => rows.filter((row) => row.id !== id || isOpen(row))), ENDED_STAYS_MS);
	announce(transfer);
}

/** Says what the row says, if there is something to say. What can still be saved can be saved from there. */
function announce(row: FileTransfer): void {
	const { id, note, status, kept } = row;
	if (!note) return;
	whenSeen(
		() => rowOf(id)?.note === note,
		() => {
			const said = toast(about(row), {
				tone: status === 'failed' ? 'warning' : 'info',
				...(kept ? { action: get(_)('common.save'), onAction: () => saveTransfer(id), timeout: 30_000 } : {})
			});
			if (kept) announced.set(id, said);
		}
	);
}

/** A line that comes and goes in a hidden tab is said to nobody: it waits until somebody looks, if it is still true then. */
function whenSeen(stillTrue: () => boolean, speak: () => void): void {
	if (typeof document === 'undefined' || !document.hidden) return speak();
	document.addEventListener('visibilitychange', () => { if (stillTrue()) speak(); }, { once: true });
}

/** The connection went away before the end. */
function lost(run: Run): void {
	if (run.open) finish(run, 'failed', named('transfer.why_lost', run.person));
	else noWay(run);
}

/** What is here is not what was offered. */
function broken(run: Run, note: TransferNote): void {
	finish(run, 'failed', note, tell(run, 'broken'));
}

// ---- how two devices find each other

/** Makes the connection; `greet` says the first words on it. What goes wrong here ends the transfer in words. */
async function connect(run: Run, greet: (pc: RTCPeerConnection) => Promise<void>): Promise<void> {
	try {
		await prefetchTurnCredentials();
		if (run.over) return;
		run.near = !getStunServers().length && !getTurnConfig();
		sameNetworkOnly.set(run.near ? run.scope : '');
		const pc = (run.pc = new RTCPeerConnection(buildRTCConfig()));
		// Those found in time are in the offer or the answer already.
		pc.onicecandidate = ({ candidate }) => { if (candidate && run.out) say(run, 'p2p-ice-candidate', { candidate: candidate.toJSON() }); };
		// 'disconnected' is a gap it can come back from; 'failed' is the end.
		pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') lost(run); };
		await greet(pc);
	} catch (error) {
		if (run.over) return;
		console.warn('[P2P] No connection:', error);
		noWay(run);
	}
}

/** One more way to reach the other side, for later. */
function keepWay(late: RTCIceCandidateInit[], way: RTCIceCandidateInit): void {
	if (late.length < MOST_WAYS && JSON.stringify(way ?? '').length <= LONGEST_WAY) late.push(way);
}

/** Another way to reach the other side. It waits for their description, which it belongs to. */
function reach(run: Run, ...ways: RTCIceCandidateInit[]): void {
	for (const way of ways) keepWay(run.late, way);
	if (!run.pc?.remoteDescription) return;
	for (const way of run.late.splice(0)) run.pc.addIceCandidate(way).catch((error) => console.warn('[P2P] Unusable candidate:', error));
}

function attach(run: Run, dc: RTCDataChannel): void {
	run.dc = dc;
	dc.binaryType = 'arraybuffer';
	dc.bufferedAmountLowThreshold = LINE_FULL / 2;
	dc.onbufferedamountlow = () => run.wake?.();
	dc.onmessage = ({ data }) => (typeof data === 'string' ? hear(run, data) : take(run, data));
	dc.onclose = dc.onerror = () => lost(run);
	// It arrives at the other device as "open" a moment too early: what is said on it right then is
	// sometimes lost without an error (seen in Chromium). So for them it is open with our first word.
	if (run.way === 'receive') return;
	dc.onopen = () => opened(run);
	if (dc.readyState === 'open') opened(run);
}

function opened(run: Run): void {
	if (run.open) return;
	run.open = true;
	change(run.id, { note: undefined });
	if (run.way === 'send') tell(run, 'here');
	fillPlaces();
}

/**
 * As many move at once as the settings say, each way. The others are connected and wait, the oldest
 * goes first. Who receives says that there is a place, and then the sender starts when it has one too.
 */
function fillPlaces(): void {
	const { maxSimultaneousDownloads, maxSimultaneousUploads } = get(transferSettings);
	for (const [way, most] of [['receive', maxSimultaneousDownloads], ['send', maxSimultaneousUploads]] as const) {
		const all = [...runs.values()].filter((run) => run.way === way && run.open);
		let free = most - all.filter((run) => run.placed).length;
		for (const run of all) {
			if (run.placed || run.paused || !run.ready) continue;
			free -= 1;
			if (free >= 0) {
				run.placed = true;
				if (run.file) void stream(run, run.file).catch((error) => {
					console.warn('[P2P] The line took nothing more:', error);
					lost(run);
				});
				else tell(run, 'ready');
			} else if (!run.waiting) {
				run.waiting = true;
				clearTimeout(run.limit);
				change(run.id, { status: 'pending' });
				tell(run, 'wait');
			}
		}
	}
}
transferSettings.subscribe(fillPlaces);

/** What the other device says. */
function hear(run: Run, text: string): void {
	// From the first word on they do their part. An older page says none, and then the time runs out.
	clearTimeout(run.limit);
	let said: { type?: unknown; action?: unknown; fileName?: unknown } | null;
	try {
		said = JSON.parse(text);
	} catch {
		return;
	}
	switch (said?.type === 'transfer-control' ? said.action : said?.type) {
		case 'here':
			opened(run);
			break;
		case 'ready':
			run.ready = true;
			fillPlaces();
			break;
		case 'wait':
			change(run.id, { status: 'pending' });
			break;
		case 'file-meta':
			if (run.way !== 'receive') break;
			// The offered name is the one they accepted; only where none was offered does it come from here.
			run.name ||= nameHere(String(said?.fileName ?? ''));
			change(run.id, { status: 'transferring', fileName: run.name });
			break;
		case 'file-complete':
			if (run.way === 'receive') arrived(run);
			break;
		case 'received':
			if (run.sent) finish(run, 'complete');
			break;
		case 'broken':
			finish(run, 'failed', NOT_WHOLE);
			break;
		case 'cancel':
			finish(run, 'cancelled', named('transfer.why_stopped', run.person));
			break;
		case 'pause':
		case 'resume':
			rest(run, said?.action === 'pause');
	}
}

// ---- the file itself

const moved = (run: Run) => ({
	transferredBytes: run.moved,
	progress: run.size ? run.moved / run.size : 1,
	completedChunks: Math.ceil(run.moved / CHUNK_SIZE)
});

/** How far it is and how fast, four times a second at most: each time the list is drawn again. */
function progress(run: Run): void {
	const now = Date.now();
	const last = run.speed.at(-1);
	if (last && now - last.at < 250) return;
	run.speed.push({ at: now, bytes: run.moved });
	while (now - run.speed[0].at > 3_000) run.speed.shift();
	const [first] = run.speed;
	change(run.id, { ...moved(run), speedBytesPerSec: now > first.at ? Math.round(((run.moved - first.bytes) * 1000) / (now - first.at)) : undefined });
}

/** Sends piece by piece, as fast as the line takes it. */
async function stream(run: Run, file: File): Promise<void> {
	change(run.id, { status: 'transferring' });
	run.dc?.send(JSON.stringify({ type: 'file-meta', fileName: file.name, fileSize: file.size, transferId: run.id }));
	while (run.moved < run.size) {
		while (!run.over && (run.paused || run.dc!.bufferedAmount > LINE_FULL)) await new Promise<void>((wake) => { run.wake = wake; });
		if (run.over) return;
		const chunk = await file.slice(run.moved, run.moved + CHUNK_SIZE).arrayBuffer().catch(() => null);
		if (run.over) return;
		// Moved, deleted or changed since it was picked.
		if (!chunk?.byteLength) return broken(run, { key: 'transfer.why_unreadable' });
		if (run.dc?.readyState !== 'open') return lost(run);
		run.dc.send(chunk);
		run.moved += chunk.byteLength;
		progress(run);
	}
	if (run.dc?.readyState !== 'open') return lost(run);
	run.dc.send(JSON.stringify({ type: 'file-complete' }));
	run.sent = true;
	change(run.id, { ...moved(run), status: 'verifying', speedBytesPerSec: undefined });
}

function take(run: Run, chunk: ArrayBuffer): void {
	if (run.way !== 'receive' || !chunk.byteLength) return;
	run.moved += chunk.byteLength;
	if (run.moved > run.size) return broken(run, NOT_WHOLE);
	run.chunks.push(chunk);
	if (run.chunks.length === CHUNKS_PER_BLOCK) run.blocks.push(new Blob(run.chunks.splice(0)));
	progress(run);
}

/** The sender says that was all. They hear that it is here; what this device does with it can take a while, and is not their business. */
function arrived(run: Run): void {
	if (run.moved !== run.size) return broken(run, NOT_WHOLE);
	change(run.id, { ...moved(run), speedBytesPerSec: undefined, kept: new File([...run.blocks, ...run.chunks], run.name) });
	end(run, tell(run, 'received'));
	makeRoom();
	// The Android app has no downloads, only the share sheet, and that one does not open by itself.
	if (isAndroidApp()) notSaved(run.id, 'unsaved');
	else saveTransfer(run.id);
}

/** Files a browser was asked to save go, the oldest first, when too much is kept. One that nobody has saved stays. */
function makeRoom(): void {
	const asked = get(transferHistory).map(({ transfer }) => transfer);
	let all = [...asked, ...get(activeTransfers).filter(isOpen)].reduce((sum, { kept }) => sum + (kept?.size ?? 0), 0);
	for (const { id, kept } of asked.reverse()) {
		if (all <= KEPT_AT_MOST) return;
		if (!kept) continue;
		all -= kept.size;
		changeEverywhere(id, { kept: undefined });
	}
}

/** One that is over stands in the history, and for a moment also in the list it ran in. */
function changeEverywhere(id: string, now: Partial<FileTransfer>): void {
	change(id, now);
	transferHistory.update((entries) => entries.map((entry) => (entry.transfer.id === id ? { ...entry, transfer: { ...entry.transfer, ...now } } : entry)));
}

/** It is here, and stays until somebody saves it or takes it away. */
function notSaved(id: string, status: 'unsaved' | 'failed'): void {
	hush(id);
	change(id, { status, note: { key: status === 'failed' ? 'transfer.why_not_saved' : 'transfer.not_saved_yet' } });
	const row = rowOf(id);
	if (row) announce(row);
}

/** One after the other: the app has one save window, and refuses a second one while it is open. */
let saves: Promise<void> = Promise.resolve();
const inLine = new Set<string>();
export function saveTransfer(id: string): void {
	const row = rowOf(id);
	if (!row?.kept || inLine.has(id)) return;
	inLine.add(id);
	if (row.status !== 'complete') change(id, { status: 'saving' });
	saves = saves.then(() => save(id)).catch((error) => console.warn('[P2P] Not saved:', error)).finally(() => inLine.delete(id));
}

/** What became of it: 'saved' is certain, 'download-requested' is only asked for. */
async function handOver(file: File): ReturnType<typeof saveToComputer> {
	if (!isAndroidApp()) return saveToComputer(file.name, file);
	await openAndroidShareSheet({ files: [file] });
	return 'download-requested';
}

async function save(id: string): Promise<void> {
	const file = rowOf(id)?.kept;
	// Taken away while another one was being saved.
	if (!file) return;
	const answer = await handOver(file).catch((error) => {
		console.warn('[P2P] Not saved:', error);
		return 'error' as const;
	});
	const row = rowOf(id);
	if (!row) return;
	const again = row.status === 'complete';
	if (answer === 'saved' || answer === 'download-requested') {
		hush(id);
		// Only asked for: a browser may have asked the person first and got a no. So it can be had again.
		changeEverywhere(id, { status: 'complete', note: undefined, kept: answer === 'saved' ? undefined : file });
		if (!again) fileAway(rowOf(id)!);
	} else if (!again) notSaved(id, answer === 'cancelled' ? 'unsaved' : 'failed');
	else if (answer !== 'cancelled') toast(about({ ...row, note: { key: 'transfer.why_not_saved' } }), { tone: 'warning' });
}

/** Either side can pause it, and either can let it go on. Its place is free meanwhile; when it goes on, it goes on at once. */
function rest(run: Run, paused: boolean): void {
	if (run.sent || run.paused === paused) return;
	run.paused = paused;
	run.placed = !paused;
	run.speed = [];
	change(run.id, { status: paused ? 'paused' : 'transferring', speedBytesPerSec: undefined });
	run.wake?.();
	fillPlaces();
}

// ---- what a person does

/** One file after the other: a place that cannot be taken out of a film is asked about, and only one question is open at a time. */
let looks: Promise<unknown> = Promise.resolve();
/** The file as it goes, or null when they chose to keep it here. Its turn can come when somebody else is signed in: nobody is asked about it then. */
function look(picked: File, scope: string): Promise<File | null> {
	const looked = looks.then(async () => {
		if (scope !== get(expressionScope)) return null;
		try { return await withoutPlace(picked); } catch { return null; }
	});
	looks = looked;
	return looked;
}

/** Its number. Nothing goes by it when they chose to keep the file here, or when somebody else is signed in by then. */
export async function sendFileP2P(person: TransferPerson, picked: File, { nameless = false }: { nameless?: boolean } = {}): Promise<string> {
	const id = `p2p-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const scope = get(expressionScope);
	const file = await look(picked, scope);
	if (!file || scope !== get(expressionScope)) return id;
	mine.add(id);
	const run = begin({ id, way: 'send', person, name: file.name, size: file.size, file }, { status: 'preparing', source: { file: picked, nameless, scope } });
	await connect(run, async (pc) => {
		attach(run, pc.createDataChannel('file-transfer', { ordered: true }));
		await pc.setLocalDescription(await pc.createOffer());
		await gathered(pc);
		if (run.over) return;
		const offer = () => say(run, 'p2p-offer', { offer: { type: 'offer', sdp: pc.localDescription?.sdp }, fileName: nameless ? NAMELESS : file.name, fileSize: file.size });
		run.out = offer();
		if (!run.out) return finish(run, 'failed', { key: 'wb.away' });
		change(id, { status: 'requesting', note: named('transfer.waiting_for', person) });
		limit(run, ANSWER_LIMIT_MS, () => giveUp(run, named('transfer.why_no_answer', person)));
		waitFor(id, { person, left: () => giveUp(run, named('transfer.why_offline', person)), again: offer });
	});
	return id;
}

/** Also when they offer it once more after this, and on a new line: then it may have got lost. */
function sayYes(run: Run): void {
	limit(run, CONNECT_LIMIT_MS, () => noWay(run));
	reply(run, { type: 'answer', sdp: run.pc?.localDescription?.sdp ?? '', by: run.by });
}

/** Why nothing can be accepted here right now. */
const cannotAccept = (): string | null => (!hasPeerConnection() ? 'direct_dm.problem.no_webrtc' : !get(socket)?.connected ? 'wb.away' : null);

export async function acceptFileTransfer(id: string): Promise<void> {
	const offer = get(incomingFileOffers).find((listed) => listed.id === id);
	if (!offer) return;
	// The offer stays where it is, to be refused, or accepted when it can work.
	const cannot = cannotAccept();
	if (cannot) return void toast(get(_)(cannot), { tone: 'warning' });
	unlist(id);
	const run = begin({ id, way: 'receive', person: offer.person, name: offer.fileName, size: offer.fileSize, by: Math.random().toString(36).slice(2) }, { status: 'connecting' });
	await connect(run, async (pc) => {
		pc.ondatachannel = ({ channel }) => { if (!run.dc) attach(run, channel); };
		await pc.setRemoteDescription(offer.offer);
		reach(run, ...offer.late);
		await pc.setLocalDescription(await pc.createAnswer());
		await gathered(pc);
		if (run.over) return;
		// When the line is gone at this moment, it goes with the next one.
		run.out = true;
		sayYes(run);
	});
}

export function rejectFileTransfer(id: string): void {
	const offer = unlist(id);
	if (offer) sayLast(offer, { type: 'declined' });
}

/** Takes the row away, and with it a file that nobody saved. */
export function removeTransfer(id: string): void {
	hush(id);
	activeTransfers.update((rows) => rows.filter((row) => row.id !== id));
	transferHistory.update((entries) => entries.filter(({ transfer }) => transfer.id !== id));
}

export function cancelTransfer(id: string): void {
	const run = runs.get(id);
	if (!run) {
		// It is here already, and waits for its save window.
		if (rowOf(id)?.status === 'saving') removeTransfer(id);
		return;
	}
	const told = tell(run, 'cancel');
	if (!told && run.way === 'receive') sayLast(run, { type: 'declined', by: run.by });
	else if (!told && run.out) reply(run, { type: 'withdrawn' });
	finish(run, 'cancelled', undefined, told);
}

export function pauseTransfer(id: string): void {
	const run = runs.get(id);
	if (run && tell(run, 'pause')) rest(run, true);
}

export function resumeTransfer(id: string): void {
	const run = runs.get(id);
	if (run && tell(run, 'resume')) rest(run, false);
}

/** The same file to the same person, as a new offer. The row of the last try goes. On another server that number is somebody else. */
export function restartTransfer(id: string): void {
	const row = rowOf(id);
	if (!row?.source || row.source.scope !== get(expressionScope) || !isTerminalStatus(row.status)) return;
	removeTransfer(id);
	transfersTab.set('outgoing');
	void sendFileP2P(row.person, row.source.file, { nameless: row.source.nameless });
}

/** Names of files and people are not for the next person on this device, and nothing goes on without them. */
onAuthSessionCleared((server) => {
	// Another window can sign out of another server, and that is heard here too.
	if (server !== getServerUrl()) return;
	// Newest first: no place that gets free is given to one that is over in a moment.
	for (const id of [...runs.keys()].reverse()) cancelTransfer(id);
	for (const { id } of get(incomingFileOffers)) unlist(id);
	for (const { id } of get(activeTransfers)) removeTransfer(id);
	transferHistory.set([]);
	lastWords.clear();
});

// ---- what the server passes on

function unlist(id: string): IncomingFileOffer | undefined {
	const offer = get(incomingFileOffers).find((listed) => listed.id === id);
	if (offer) incomingFileOffers.update((offers) => offers.filter((listed) => listed.id !== id));
	hush(id);
	waitNoMore(id);
	return offer;
}

/** An offer nobody can accept any more: it is said, and stays to be read in the history. */
function offerGone(id: string, why: string): IncomingFileOffer | undefined {
	const offer = unlist(id);
	if (!offer) return;
	const { person, fileName, fileSize } = offer;
	fileAway({
		id, person, fileName, fileSize, transferredBytes: 0, direction: 'receive', progress: 0, status: 'cancelled',
		totalChunks: 0, completedChunks: 0, note: named(why, person)
	});
	return offer;
}

export function handleP2PIncomingOffer(data: { transferId: string; senderId: string; senderUsername: string; offer: RTCSessionDescriptionInit; fileName: string; fileSize: number }): void {
	// A panel in a window of its own has no list of them. The main window gets this one too.
	if (isDetachedWindow()) return;
	const id = data.transferId;
	const known = get(incomingFileOffers).find((listed) => listed.id === id);
	const run = runs.get(id);
	if (run?.way === 'receive' && run.person.id === data.senderId && run.out && !run.open) return void sayYes(run);
	// My own offer comes back when it goes to another device of mine; nobody else may use a number that is taken.
	if (mine.has(id) || run || rowOf(id)?.kept || (known && known.person.id !== data.senderId)) return;
	const sdp = data.offer?.sdp;
	if (typeof sdp !== 'string' || sdp.length > LONGEST_SDP) return;
	// Said again it is still the one that is listed, with every way to reach them that came since.
	const offer: IncomingFileOffer = known ?? {
		id,
		person: { id: data.senderId, name: data.senderUsername },
		fileName: !data.fileName || data.fileName === NAMELESS ? '' : nameHere(data.fileName),
		fileSize: Number.isSafeInteger(data.fileSize) && data.fileSize > 0 ? data.fileSize : 0,
		offer: { type: 'offer', sdp },
		late: [],
		scope: get(expressionScope)
	};
	// They still wait: a no is said again. Where this device gave up, it can try again.
	const last = lastWords.get(id);
	if (last?.person.id === data.senderId && last.answer.type === 'declined') return void reply(offer, last.answer);
	if (!known && full(get(incomingFileOffers), offer.person)) return void reply(offer, { type: 'declined' });
	lastWords.delete(id);
	waitFor(id, {
		person: offer.person,
		left: () => {
			const gone = offerGone(id, 'transfer.why_offline');
			// They may only be invisible, and wait.
			if (gone) sayLast(gone, { type: 'unreachable' });
		},
		// They do not wait any longer than this; that it is over may not have been heard here.
		timer: setTimeout(() => offerGone(id, 'transfer.why_withdrawn'), ANSWER_LIMIT_MS + GONE_MS)
	});
	if (known) return;
	// The row of a try before this one goes.
	removeTransfer(id);
	incomingFileOffers.update((offers) => [...offers, offer]);
	// Whoever does not catch the line below finds it on the rail.
	addStub('transfers');
	const unasked = acceptsWithoutAsking(get(transferSettings), offer.person.id, offer.fileSize) && !cannotAccept() && !full([...runs.values()].filter(({ way }) => way === 'receive'), offer.person);
	if (unasked) void acceptFileTransfer(id);
	whenSeen(
		() => (unasked ? runs.has(id) : get(incomingFileOffers).some((listed) => listed.id === id)),
		() => {
			const said = toast(get(_)(unasked ? 'transfer.coming' : 'transfer.offered', { values: { name: offer.person.name, size: transferSize(offer.fileSize) } }), {
				action: get(_)('panels.show'),
				onAction: () => {
					transfersTab.set(unasked ? 'active' : 'incoming');
					openRightPanel('transfers');
				},
				timeout: unasked ? undefined : 30_000
			});
			if (!unasked) announced.set(id, said);
		}
	);
}

/** The server does not pass an offer on. It does not say why, so neither does this. */
export function handleP2PRefused({ transferId }: { transferId: string }): void {
	const run = runs.get(transferId);
	if (run?.way === 'send') finish(run, 'failed', named('transfer.why_refused', run.person));
}

export async function handleP2PAnswer({ transferId: id, senderId, answer }: { transferId: string; senderId: string; answer: Answer | RTCSessionDescriptionInit }): Promise<void> {
	const word = (answer ?? {}) as Answer;
	const offer = get(incomingFileOffers).find((listed) => listed.id === id);
	const run = runs.get(id);
	// They know how it ended here.
	if ((word.type === 'settled' || word.type === 'withdrawn') && lastWords.get(id)?.person.id === senderId) lastWords.delete(id);
	if ((offer ?? run)?.person.id !== senderId) {
		// A yes to an offer that is over here: they hear it, or they wait for a connection that never comes.
		if (!run && word.type === 'answer' && mine.has(id)) reply({ id, person: { id: senderId, name: '' }, scope: get(expressionScope) }, { type: 'withdrawn' });
		return;
	}
	if (offer) {
		if (word.type === 'withdrawn') offerGone(id, 'transfer.why_withdrawn');
		else if (word.type === 'settled') unlist(id);
	} else if (run?.way === 'receive') {
		if (word.type === 'withdrawn') finish(run, 'cancelled', named('transfer.why_withdrawn', run.person));
		else if (word.type === 'settled' && word.by !== run.by) {
			// Another device of mine was faster: it goes on there, and leaves no row here.
			end(run);
			activeTransfers.update((rows) => rows.filter((row) => row.id !== id));
		}
	} else if (run && word.type === 'declined' && (!run.answered || word.by === run.by)) {
		if (!run.answered) reply(run, { type: 'settled' });
		finish(run, 'cancelled', named(run.answered ? 'transfer.why_stopped' : 'transfer.why_declined', run.person));
	} else if (run && word.type === 'unreachable') {
		// Said before the two found each other after all, or by a device that did not get it: it goes on.
		if (run.open || (run.answered && word.by !== run.by)) return;
		if (!run.answered) reply(run, { type: 'settled' });
		noWay(run);
	} else if (run?.pc && word.type === 'answer' && !run.answered) {
		waitNoMore(id);
		run.answered = true;
		run.by = word.by;
		reply(run, { type: 'settled', by: word.by });
		change(id, { status: 'connecting', note: undefined });
		limit(run, CONNECT_LIMIT_MS, () => noWay(run));
		try {
			await run.pc.setRemoteDescription({ type: 'answer', sdp: word.sdp });
			reach(run);
		} catch (error) {
			console.warn('[P2P] Unusable answer:', error);
			noWay(run);
		}
	}
}

export function handleP2PIceCandidate({ transferId: id, senderId, candidate }: { transferId: string; senderId: string; candidate: RTCIceCandidateInit }): void {
	const run = runs.get(id);
	if (run) {
		if (run.person.id === senderId) reach(run, candidate);
		return;
	}
	const offer = get(incomingFileOffers).find((listed) => listed.id === id);
	if (offer?.person.id === senderId) keepWay(offer.late, candidate);
}
