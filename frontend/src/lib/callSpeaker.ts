/**
 * The speaker a call is heard through. Voices come out of <audio> elements (straight between two people) and out of
 * audio graphs (through the server, placed voices). All of them follow the one choice made here.
 */

/** What can play somewhere else: an <audio>, or a whole audio graph. Without `setSinkId` it cannot. */
export interface CallPlayer { setSinkId?(id: string): Promise<void> }

const KEY = 'wabi-call-audio-output';
const players = new Set<CallPlayer>();

/** What was picked. '' is the speaker this device uses for everything. */
let picked = '';
try { picked = localStorage.getItem(KEY) ?? ''; } catch { /* no storage here */ }
/** Where calls play now: what was picked, or '' while that is not plugged in. */
let now = picked;

/** The browser's row for "whatever the system uses"; an audio graph only knows it as ''. */
const sink = (id: string) => id === 'default' ? '' : id;

const missing = (error: unknown) => (error as DOMException | undefined)?.name === 'NotFoundError';

export const callSpeaker = (): string => now;

/** `player` plays voices of a call from now on. Returns what ends that. */
export function playsCall(player: CallPlayer): () => void {
	players.add(player);
	if (now) void player.setSinkId?.(now).catch((error) => { if (missing(error)) now = ''; });
	return () => { players.delete(player); };
}

/** For an <audio> in a component. */
export function throughCallSpeaker(node: HTMLMediaElement) {
	return { destroy: playsCall(node as CallPlayer) };
}

async function playOn(id: string): Promise<boolean> {
	const before = now;
	now = id;
	const all = await Promise.allSettled([...players].map((player) => player.setSinkId ? player.setSinkId(id) : Promise.reject(new Error('This browser plays it where it wants'))));
	if (!all.length || all.some(({ status }) => status === 'fulfilled')) return true;
	if (now === id) now = before;
	return false;
}

/** False: that speaker does not start, and the call is heard where it was before. */
export async function pickCallSpeaker(id: string): Promise<boolean> {
	if (!await playOn(sink(id))) return false;
	picked = sink(id);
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
	let way: { element: HTMLAudioElement & CallPlayer; node: MediaStreamAudioDestinationNode } | null = null;
	return {
		async setSinkId(id) {
			if (!id) {
				if (!way) return;
				out.disconnect(way.node); out.connect(context.destination);
				way.element.pause(); way.element.srcObject = null;
				way = null;
				return;
			}
			if (way) return way.element.setSinkId!(id);
			const element = new Audio() as HTMLAudioElement & CallPlayer, node = context.createMediaStreamDestination();
			element.srcObject = node.stream;
			await element.setSinkId!(id); // when this fails the graph goes on as before
			await element.play();
			out.connect(node); out.disconnect(context.destination);
			way = { element, node };
		}
	};
}
