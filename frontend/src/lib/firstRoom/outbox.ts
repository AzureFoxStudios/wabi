/**
 * The app's own outbox (lib/wabidb), for what is written in the small room before the app is here. Whoever closes
 * the page while a message is on its way finds it in the app the next time, and the app goes on with it there.
 *
 * Only for a room that keeps its messages: what is said in any other must not be written down (`skipWelcome`
 * leads to none of those). That something can't be written down never stops a message: then it is only in this page.
 */
import { groupMembership } from '$lib/groupAccess';
import { getWabiDB, openWabiDB, sentFromElsewhere } from '$lib/wabidb';
import type { Outbox } from './talk';

const queue = async () => { await openWabiDB(); return getWabiDB()!; };
/** A disk that does not answer holds no message up for longer than that. */
const PATIENCE_MS = 1000;
const atMost = (work: Promise<unknown>) => Promise.race([
	work.then(() => {}, (error) => console.warn('[first room] The outbox', error)), new Promise<void>((resolve) => setTimeout(resolve, PATIENCE_MS))
]);

export function outboxOf(channelId: string): Outbox {
	/** One after the other: a slow disk must not write down a message that was taken out again meanwhile. */
	let last: Promise<unknown> = Promise.resolve();
	const inTurn = (work: () => Promise<unknown>) => atMost(last = last.then(work, work));
	return {
		// The app may start behind this page meanwhile. What waits here leaves from here, in the order it was written in.
		waits: (clientMessageId, text, forApp) => {
			if (!forApp) sentFromElsewhere.add(clientMessageId);
			return inTurn(() => queue().then((db) => db.enqueue({ scopeId: 'corechat', type: 'send-message', payload: { channelId, text, type: 'text', clientMessageId } })));
		},
		note: (clientMessageId, text, knows) => inTurn(() => queue().then((db) => db.noteAttempt({ channelId, text, type: 'text', clientMessageId }, knows, true))
			.finally(() => sentFromElsewhere.delete(clientMessageId))),
		there: (clientMessageId, messageId, timestamp) => inTurn(() => queue().then((db) => db.settleMessageReceipt(channelId, clientMessageId, groupMembership.realm(), { status: 'synced', as: { messageId, timestamp } }))),
		back: (clientMessageId) => inTurn(() => queue().then((db) => db.takeMessage(channelId, clientMessageId)))
	};
}
