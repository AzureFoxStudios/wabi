/**
 * Open words for a private conversation that waited on this device, or that go to the server once more. Somebody can
 * have turned encryption on there while this device was away, and a server that refuses open words has read them. So
 * they leave only when the server has said, over the connection that stands now, that the conversation is readable.
 * Where it is not any more they are sealed first.
 */
import { get } from 'svelte/store';
import { askStanding, standing, whenTold } from './e2ee';
import { looksLikePrivateConversationId } from './e2eeChannelPolicy';
import { isE2eeEnvelopeText } from './e2eeEnvelope';
import { E2eeUnansweredError } from './e2eeSendFailure';
import { connected, getSocket } from './socketConnection';

/** `ask`: nobody has said yet how it stands there now, so it stays here for the moment. */
export function wayOf(channelId: string, text: string): 'go' | 'seal' | 'ask' {
	if (isE2eeEnvelopeText(text) || !looksLikePrivateConversationId(channelId)) return 'go';
	return ({ readable: 'go', sealed: 'seal', unknown: 'ask' } as const)[standing(channelId)];
}

/** What waits here. Set by unsentMessages.ts, which holds it. */
let them = {
	wait: (_channelId: string): boolean => false,
	/** The server has said how it stands there. */
	goOn: (_channelId: string): void => {},
	/** The server says that this person is not in it, or that it is not there. */
	noWay: (_channelId: string): void => {}
};
export function whenOpenWordsWait(those: typeof them): void {
	them = those;
	whenTold((channelId) => them.goOn(channelId));
}

/** In milliseconds: when a question without an answer is asked again, and how long that may grow. */
export const askingHow = { first: 2_000, longest: 60_000 };
/** The connection over which each conversation is being asked about. */
const asking = new Map<string, object>();
/** Ask the server how it stands there, again and again while the line stands and something waits. Its answer sets it going. */
export async function askAbout(channelId: string): Promise<void> {
	const sock = getSocket();
	if (!sock || asking.get(channelId) === sock) return;
	asking.set(channelId, sock);
	const stands = () => getSocket() === sock && get(connected);
	try {
		for (let pause = askingHow.first; stands(); pause = Math.min(pause * 2, askingHow.longest)) {
			const status = await askStanding(channelId).then(() => 0, (error) => error instanceof E2eeUnansweredError ? error.status : 0);
			if (!stands() || standing(channelId) !== 'unknown') return;
			if (status === 403 || status === 404) { them.noWay(channelId); return; }
			await new Promise((goOn) => setTimeout(goOn, pause));
			if (!them.wait(channelId)) return;
		}
	} finally { if (asking.get(channelId) === sock) asking.delete(channelId); }
}
