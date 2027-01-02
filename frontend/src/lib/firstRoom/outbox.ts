/**
 * The app's own outbox (lib/wabidb), for what is written in the small room before the app is here. Whoever closes
 * the page while a message is on its way finds it in the app the next time, and the app goes on with it there.
 *
 * Only for a room that keeps its messages: what is said in any other must not be written down (`skipWelcome`
 * leads to none of those). That something can't be written down never stops a message: then it is only in this page.
 */
import { groupMembership } from '$lib/groupAccess';
import { getWabiDB, openWabiDB } from '$lib/wabidb';
import type { Outbox } from './talk';

const queue = async () => { await openWabiDB(); return getWabiDB()!; };
/** A disk that does not answer holds no message up for longer than that. */
const PATIENCE_MS = 1000;
const atMost = (work: Promise<unknown>) => Promise.race([
	work.then(() => {}, (error) => console.warn('[first room] The outbox', error)), new Promise<void>((resolve) => setTimeout(resolve, PATIENCE_MS))
]);

export const outboxOf = (channelId: string): Outbox => ({
	note: (clientMessageId, text, knows) => atMost(queue().then((db) => db.noteAttempt({ channelId, text, type: 'text', clientMessageId }, knows, true))),
	there: (clientMessageId, messageId, timestamp) => atMost(queue().then((db) => db.settleMessageReceipt(channelId, clientMessageId, groupMembership.realm(), { status: 'synced', as: { messageId, timestamp } }))),
	back: (clientMessageId) => atMost(queue().then((db) => db.takeMessage(channelId, clientMessageId)))
});
