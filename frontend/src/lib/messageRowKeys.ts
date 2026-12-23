import type { Message } from './socket-types';

/**
 * Keys for the rows of one message list. A message sent here is first drawn under an id made on
 * this device. When the server confirms it, its row keeps that key: under the server's id it would
 * be taken off the page and built again, and a click, the hover and the focus on it would be lost.
 */
export function createMessageRowKeys(): (messages: Message[]) => string[] {
	// Client id of each row drawn last time → the server's id, or '' while it is being sent.
	let drawn = new Map<string, string>();
	return (messages) => {
		const now = new Map<string, string>();
		const isLocal = (message: Message) => !message.id || String(message.id).startsWith('optimistic:');
		const clientId = (message: Message) => message.clientMessageId || message.clientNonce || '';
		for (const message of messages) if (isLocal(message) && clientId(message)) now.set(clientId(message), '');
		const keys = messages.map((message, index) => {
			const id = String(message.id || ''), sentAs = clientId(message);
			if (isLocal(message)) return sentAs || id || `__missing_${index}`;
			const drawnFor = drawn.get(sentAs);
			if (drawnFor === undefined || (drawnFor && drawnFor !== id) || now.has(sentAs)) return id;
			now.set(sentAs, id);
			return sentAs;
		});
		drawn = now;
		return keys;
	};
}
