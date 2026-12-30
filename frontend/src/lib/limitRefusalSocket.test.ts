import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { addMessages, locale } from 'svelte-i18n';
import { ME, connect } from '../../test/callCoreFixture';
import es from './i18n/locales/es.json';

const { SocketManager } = await import('./socketConnectionCore');
const { channelMessages, currentUser, editMessage } = await import('./socket');
const { toasts } = await import('./toast');
const { startUnsentMessages } = await import('./unsentNotice');

addMessages('es', es as never);

test('what is too long is refused in the reader’s language: a send, an edit and a new thread', async () => {
	const shown: string[] = [];
	(globalThis as any).dispatchEvent = (event: CustomEvent) => { shown.push(event.detail?.message); return true; };
	const socket = connect();
	const manager = new SocketManager() as any;
	manager.socketInstance = socket;
	manager.bindStateEventListeners(socket);
	socket.receive('init', { channels: [], users: [], serverMembers: [] });
	currentUser.set({ id: `user-${ME}`, dbUserId: ME, username: 'me' } as never);
	locale.set('es');
	const stop = startUnsentMessages();
	const mine = { user: 'me', userId: `user-${ME}`, timestamp: 1, type: 'text' };
	channelMessages.set({ hall: [
		{ ...mine, id: 'm1', text: 'before' },
		{ ...mine, id: 'optimistic:a', clientMessageId: 'a', text: 'long', deliveryState: 'sending' }
	] as never });

	socket.receive('message-error', { channelId: 'hall', clientMessageId: 'a', code: 'send_too_large', outcome: 'rejected', error: 'English' });
	expect(get(channelMessages).hall[1]).toMatchObject({ deliveryState: 'failed', deliveryOutcome: 'rejected', deliveryError: `No enviado: ${es.limit_refusal.send_too_large}` });

	await editMessage('hall', 'm1', 'after');
	socket.receive('edit-error', { messageId: 'm1', code: 'message_too_long', error: 'English' });
	expect(get(channelMessages).hall[0].text).toBe('before');
	expect(JSON.stringify(get(toasts))).toContain(`No se guardó el cambio. ${es.limit_refusal.message_too_long}`);

	// One that was sent before the page was loaded again.
	socket.receive('edit-error', { messageId: 'gone', code: 'encrypted_message_too_long', error: 'English' });
	socket.receive('create-thread-error', { channelId: 'hall', code: 'body_too_long', error: 'English' });
	socket.receive('create-thread-error', { channelId: 'hall', error: 'The server says why' });
	expect(shown).toEqual([`No se guardó el cambio. ${es.limit_refusal.encrypted_message_too_long}`, es.limit_refusal.body_too_long, 'The server says why']);
	stop();
	locale.set('en');
});
