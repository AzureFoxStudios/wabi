/**
 * The speaker a call is heard through. Voices come out of <audio> elements (straight between two people) and out of
 * audio graphs (through the server, placed voices). All of them follow the one choice made here.
 */

/** What can play somewhere else: an <audio>, or a whole audio graph. Without `setSinkId` it cannot. */
export interface CallPlayer {
	setSinkId?(id: string): Promise<void>;
	/** It plays nothing of a call any more. */
	stop?(): void;
}

// Not `wabi-call-audio-output`: older versions wrote down there what people picked and never used it.
const KEY = 'wabi-call-speaker';
const players = new Set<CallPlayer>();

/** What was picked. '' is the speaker this device uses for everything. */
let picked = '';
try { picked = localStorage.getItem(KEY) ?? ''; } catch { /* no storage here */ }
/** Where calls play now: what was picked, or '' while that is not plugged in. */
let now = picked;
/** The last one that everything went to. */
let works = picked;

/** The browser's row for "whatever the system uses"; an audio graph only knows it as ''. */
const sink = (id: string) => id === 'default' ? '' : id;

const missing = (error: unknown) => (error as DOMException | undefined)?.name === 'NotFoundError';

export const callSpeaker = (): string => now;

/** `player` plays voices of a call from now on. Returns what ends that. */
export function playsCall(player: CallPlayer): () => void {
	players.add(player);
	if (now) void player.setSinkId?.(now).catch((error) => { if (missing(error)) now = works = ''; });
	return () => { players.delete(player); player.stop?.(); };
}

/** For an <audio> in a component. */
export function throughCallSpeaker(node: HTMLMediaElement) {
	return { destroy: playsCall(node as CallPlayer) };
}

/** False: that speaker does not start, or this browser plays it where it wants. */
async function send(player: CallPlayer, id: string): Promise<boolean> {
	if (!player.setSinkId) return !id;
	try { await player.setSinkId(id); return true; } catch { return false; }
}

/** All voices go there, or none: half a call in the headset and half in the room helps nobody. */
async function playOn(id: string): Promise<boolean> {
	const all = [...players];
	now = id;
	const went = await Promise.all(all.map((player) => send(player, id)));
	if (now !== id) return true; // another one was picked meanwhile, and that one decides
	if (went.every(Boolean)) { works = id; return true; }
	now = works;
	for (const player of all) if (players.has(player)) void send(player, works);
	return false;
}

/** False: that speaker does not start, and the call is heard where it was before. */
export async function pickCallSpeaker(id: string): Promise<boolean> {
	const wanted = sink(id);
	if (!await playOn(wanted)) return false;
	if (now !== wanted) return true;
	picked = wanted;
	try { localStorage.setItem(KEY, picked); } catch { /* counts until the page closes */ }
	return true;
}

/** Something was plugged in or out. A speaker that is gone takes the voices along, and it gets them back when it is back. */
export function callSpeakersChanged(ids: string[]): void {
	const there = !picked || ids.includes(picked) ? picked : '';
	if (there !== now) void playOn(there);
}

/**
 * Firefox and Safari can send an <audio> to another speaker and not a graph. There the graph plays through one.
 * `out` is the last node before the speakers.
 */
export function graphPlayer(context: AudioContext, out: AudioNode): CallPlayer {
	if ('setSinkId' in context) return context as CallPlayer;
	if (typeof HTMLMediaElement === 'undefined' || !('setSinkId' in HTMLMediaElement.prototype)) return {};
	type Element = HTMLAudioElement & CallPlayer;
	let way: { element: Element; node: MediaStreamAudioDestinationNode } | null = null, stopped = false;
	const hush = (element: Element) => { element.pause(); element.srcObject = null; };
	async function go(id: string): Promise<void> {
		if (way && id) return way.element.setSinkId!(id);
		if (way) {
			out.disconnect(way.node); out.connect(context.destination);
			hush(way.element);
			way = null;
		}
		if (!id) return;
		const element = new Audio() as Element, node = context.createMediaStreamDestination();
		element.srcObject = node.stream;
		try {
			await element.setSinkId!(id); // when this fails the graph goes on as before
			await element.play();
		} catch (error) { hush(element); throw error; }
		if (stopped) return hush(element);
		out.connect(node); out.disconnect(context.destination);
		way = { element, node };
	}
	/** One after the other: two at the same time would open two of them, and everybody would be heard twice. */
	let last: Promise<void> = Promise.resolve();
	return {
		setSinkId: (id) => last = last.catch(() => {}).then(() => go(id)),
		stop() { stopped = true; if (way) hush(way.element); }
	};
}
