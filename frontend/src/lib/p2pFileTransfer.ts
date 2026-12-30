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
 */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { onAuthSessionCleared } from './authSession';
import { isDetachedWindow } from './detachedSession';
import { livePresenceForUser } from './dmPresentation';
import {
	activeTransfers,
	incomingFileOffers,
	isTerminalStatus,
	transferHistory,
	transfersTab,
	transferSize,
	type FileTransfer,
	type IncomingFileOffer,
	type TransferNote,
	type TransferPerson,
	type TransferStatus
} from './fileTransfers';
import { openRightPanel } from './layoutStoreRightPanel';
import { hasPeerConnection } from './mediaCapabilities';
import { gathered } from './peerConnectionReady';
import { users } from './presenceIdentity';
import type { User } from './socket-types';
import { connected, socket } from './socketConnectionState';
import { expressionScope } from './stickers/preferences';
import { toast, type ToastHandle } from './toast';
import { acceptsWithoutAsking, transferSettings } from './transferSettings';
import { buildRTCConfig, prefetchTurnCredentials } from './turnConfig';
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

const UNREACHABLE: TransferNote = { key: 'direct_dm.problem.connect_failed' };
const NOT_WHOLE: TransferNote = { key: 'transfer.why_not_whole' };

/** What travels where the server expects an answer. `by` tells the devices of one person apart. */
type Answer =
	| { type: 'answer'; sdp: string; by?: string }
	| { type: 'declined'; by?: string }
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
	/** Bytes that left or arrived. */
	moved: number;
	/** The offer or the answer has left this device. */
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
/** The line on screen that says an offer has come. It goes when the offer goes. */
const announced = new Map<string, ToastHandle>();
/** Offers made on this device, also those that are over. */
const mine = new Set<string>();
/** Offers this device said no to: one that is said again gets the same answer. */
const refused = new Set<string>();

const named = (key: string, person: TransferPerson): TransferNote => ({ key, values: { name: person.name } });

function change(id: string, now: Partial<FileTransfer>): void {
	activeTransfers.update((rows) => rows.map((row) => (row.id === id ? { ...row, ...now } : row)));
}

function begin(what: Pick<Run, 'id' | 'way' | 'person' | 'name' | 'size' | 'file' | 'by'>, row: Pick<FileTransfer, 'status' | 'source'>): Run {
	const run: Run = {
		...what, scope: get(expressionScope), pc: null, dc: null, moved: 0, out: false, answered: false,
		open: false, ready: what.way === 'receive', placed: false, waiting: false, paused: false, sent: false, over: false, late: [], chunks: [], blocks: [], speed: []
	};
	const { id, way, person, name, size } = run;
	runs.set(id, run);
	activeTransfers.update((rows) => [...rows.filter((other) => other.id !== id), {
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

/** To the other side directly. False when the two are not connected. */
function tell(run: Run, action: 'here' | 'ready' | 'wait' | 'pause' | 'resume' | 'cancel' | 'received' | 'broken'): boolean {
	if (!run.open || run.dc?.readyState !== 'open') return false;
	run.dc.send(JSON.stringify({ type: 'transfer-control', action, transferId: run.id }));
	return true;
}

/** Nobody waits for ever. */
function limit(run: Run, ms: number, note: TransferNote): void {
	clearTimeout(run.limit);
	run.limit = setTimeout(() => giveUp(run, note), ms);
}
function giveUp(run: Run, note: TransferNote): void {
	if (run.way === 'send' && !run.answered) reply(run, { type: 'withdrawn' });
	finish(run, 'failed', note);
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

/** A new line to the server. An answer may have got lost with the old one, and a server that was restarted knows no offer any more. */
let heard: unknown;
socket.subscribe((next) => {
	if (next === heard) return;
	heard = next;
	// Its first word once it knows this device: said earlier, an offer would have no name on it.
	next?.on?.('init', () => { for (const wait of waits.values()) wait.again?.(); });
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
	const { id, note } = transfer;
	transferHistory.update((entries) => [{ transfer, completedAt: Date.now() }, ...entries].slice(0, 200));
	setTimeout(() => activeTransfers.update((rows) => rows.filter((row) => row.id !== id || !isTerminalStatus(row.status))), ENDED_STAYS_MS);
	if (!note) return;
	whenSeen(
		() => get(transferHistory).some((entry) => entry.transfer === transfer),
		() => toast(`${transfer.fileName || get(_)('messages.file')}: ${get(_)(note.key, { values: note.values })}`, { tone: transfer.status === 'failed' ? 'warning' : 'info' })
	);
}

/** A line that comes and goes in a hidden tab is said to nobody: it waits until somebody looks, if it is still true then. */
function whenSeen(stillTrue: () => boolean, speak: () => void): void {
	if (typeof document === 'undefined' || !document.hidden) return speak();
	document.addEventListener('visibilitychange', () => { if (stillTrue()) speak(); }, { once: true });
}

/** The connection went away before the end. */
function lost(run: Run): void {
	finish(run, 'failed', run.open ? named('transfer.why_lost', run.person) : UNREACHABLE);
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
		const pc = (run.pc = new RTCPeerConnection(buildRTCConfig()));
		// Those found in time are in the offer or the answer already.
		pc.onicecandidate = ({ candidate }) => { if (candidate && run.out) say(run, 'p2p-ice-candidate', { candidate: candidate.toJSON() }); };
		// 'disconnected' is a gap it can come back from; 'failed' is the end.
		pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') lost(run); };
		await greet(pc);
	} catch (error) {
		if (run.over) return;
		console.warn('[P2P] No connection:', error);
		finish(run, 'failed', UNREACHABLE);
	}
}

/** Another way to reach the other side. It waits for their description, which it belongs to. */
function reach(run: Run, ...ways: RTCIceCandidateInit[]): void {
	run.late.push(...ways);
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
				if (run.file) void stream(run, run.file);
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
			run.name ||= exportFileName(String(said?.fileName ?? ''));
			change(run.id, { status: 'transferring', fileName: run.name });
			break;
		case 'file-complete':
			if (run.way === 'receive') void arrived(run);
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
	if (run.way !== 'receive') return;
	run.moved += chunk.byteLength;
	if (run.moved > run.size) return broken(run, NOT_WHOLE);
	run.chunks.push(chunk);
	if (run.chunks.length === CHUNKS_PER_BLOCK) run.blocks.push(new Blob(run.chunks.splice(0)));
	progress(run);
}

/** The sender says that was all. They hear that it is here before this device saves it: a save window can take a while. */
async function arrived(run: Run): Promise<void> {
	if (run.moved !== run.size) return broken(run, NOT_WHOLE);
	hangUp(run, tell(run, 'received'));
	change(run.id, { ...moved(run), status: 'verifying', speedBytesPerSec: undefined });
	const saved = await saveToComputer(run.name, new Blob([...run.blocks, ...run.chunks]));
	if (saved === 'error') finish(run, 'failed', { key: 'transfer.why_not_saved' });
	else finish(run, saved === 'cancelled' ? 'cancelled' : 'complete');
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

export async function sendFileP2P(person: TransferPerson, file: File, { nameless = false }: { nameless?: boolean } = {}): Promise<string> {
	const id = `p2p-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	mine.add(id);
	const run = begin({ id, way: 'send', person, name: file.name, size: file.size, file }, { status: 'preparing', source: { file, nameless, scope: get(expressionScope) } });
	await connect(run, async (pc) => {
		attach(run, pc.createDataChannel('file-transfer', { ordered: true }));
		await pc.setLocalDescription(await pc.createOffer());
		await gathered(pc);
		if (run.over) return;
		const offer = () => say(run, 'p2p-offer', { offer: { type: 'offer', sdp: pc.localDescription?.sdp }, fileName: nameless ? NAMELESS : file.name, fileSize: file.size });
		run.out = offer();
		if (!run.out) return finish(run, 'failed', { key: 'wb.away' });
		change(id, { status: 'requesting', note: named('transfer.waiting_for', person) });
		limit(run, ANSWER_LIMIT_MS, named('transfer.why_no_answer', person));
		waitFor(id, { person, left: () => giveUp(run, named('transfer.why_offline', person)), again: offer });
	});
	return id;
}

/** Also when they offer it once more after this: then it got lost. */
const sayYes = (run: Run): boolean => reply(run, { type: 'answer', sdp: run.pc?.localDescription?.sdp ?? '', by: run.by });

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
		run.out = sayYes(run);
		if (!run.out) return finish(run, 'failed', { key: 'wb.away' });
		limit(run, CONNECT_LIMIT_MS, UNREACHABLE);
	});
}

export function rejectFileTransfer(id: string): void {
	const offer = unlist(id);
	if (!offer) return;
	refused.add(id);
	reply(offer, { type: 'declined' });
}

export function cancelTransfer(id: string): void {
	const run = runs.get(id);
	if (!run) return;
	const told = tell(run, 'cancel');
	if (!told && run.way === 'receive') reply(run, { type: 'declined', by: run.by });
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
	const row = [...get(activeTransfers), ...get(transferHistory).map(({ transfer }) => transfer)].find((transfer) => transfer.id === id);
	if (!row?.source || row.source.scope !== get(expressionScope) || !isTerminalStatus(row.status)) return;
	activeTransfers.update((rows) => rows.filter((transfer) => transfer.id !== id));
	transferHistory.update((entries) => entries.filter(({ transfer }) => transfer.id !== id));
	transfersTab.set('outgoing');
	void sendFileP2P(row.person, row.source.file, { nameless: row.source.nameless });
}

/** Names of files and people are not for the next person on this device, and nothing goes on without them. */
onAuthSessionCleared(() => {
	// Newest first: no place that gets free is given to one that is over in a moment.
	for (const id of [...runs.keys()].reverse()) cancelTransfer(id);
	for (const { id } of get(incomingFileOffers)) unlist(id);
	activeTransfers.set([]);
	transferHistory.set([]);
});

// ---- what the server passes on

function unlist(id: string): IncomingFileOffer | undefined {
	const offer = get(incomingFileOffers).find((listed) => listed.id === id);
	if (offer) incomingFileOffers.update((offers) => offers.filter((listed) => listed.id !== id));
	announced.get(id)?.dismiss();
	announced.delete(id);
	waitNoMore(id);
	return offer;
}

/** An offer nobody can accept any more: it is said, and stays to be read in the history. */
function offerGone(id: string, why: string): void {
	const offer = unlist(id);
	if (!offer) return;
	const { person, fileName, fileSize } = offer;
	fileAway({
		id, person, fileName, fileSize, transferredBytes: 0, direction: 'receive', progress: 0, status: 'cancelled',
		totalChunks: 0, completedChunks: 0, note: named(why, person)
	});
}

export function handleP2PIncomingOffer(data: { transferId: string; senderId: string; senderUsername: string; offer: RTCSessionDescriptionInit; fileName: string; fileSize: number }): void {
	// A panel in a window of its own has no list of them. The main window gets this one too.
	if (isDetachedWindow()) return;
	const id = data.transferId;
	const known = get(incomingFileOffers).find((listed) => listed.id === id);
	const run = runs.get(id);
	if (run?.way === 'receive' && run.person.id === data.senderId && run.out && !run.open) return void sayYes(run);
	// My own offer comes back when it goes to another device of mine; nobody else may use a number that is taken.
	if (mine.has(id) || run || (known && known.person.id !== data.senderId)) return;
	// Said again it is still the one that is listed, with every way to reach them that came since.
	const offer: IncomingFileOffer = known ?? {
		id,
		person: { id: data.senderId, name: data.senderUsername },
		fileName: !data.fileName || data.fileName === NAMELESS ? '' : exportFileName(data.fileName),
		fileSize: Number.isSafeInteger(data.fileSize) && data.fileSize > 0 ? data.fileSize : 0,
		offer: data.offer,
		late: [],
		scope: get(expressionScope)
	};
	if (refused.has(id)) return void reply(offer, { type: 'declined' });
	waitFor(id, {
		person: offer.person,
		left: () => offerGone(id, 'transfer.why_offline'),
		// They do not wait any longer than this; that it is over may not have been heard here.
		timer: setTimeout(() => offerGone(id, 'transfer.why_withdrawn'), ANSWER_LIMIT_MS + GONE_MS)
	});
	if (known) return;
	incomingFileOffers.update((offers) => [...offers, offer]);
	const unasked = acceptsWithoutAsking(get(transferSettings), offer.person.id) && !cannotAccept();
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
	const word = answer as Answer;
	const offer = get(incomingFileOffers).find((listed) => listed.id === id);
	const run = runs.get(id);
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
	} else if (run?.pc && word.type === 'answer' && !run.answered) {
		waitNoMore(id);
		run.answered = true;
		run.by = word.by;
		reply(run, { type: 'settled', by: word.by });
		change(id, { status: 'connecting', note: undefined });
		limit(run, CONNECT_LIMIT_MS, UNREACHABLE);
		try {
			await run.pc.setRemoteDescription({ type: 'answer', sdp: word.sdp });
			reach(run);
		} catch (error) {
			console.warn('[P2P] Unusable answer:', error);
			finish(run, 'failed', UNREACHABLE);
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
	if (offer?.person.id === senderId && offer.late.length < 50) offer.late.push(candidate);
}
