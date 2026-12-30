import { beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { clearConversationPaymentLaunch, pendingConversationPaymentLaunch, queueConversationPaymentLaunch, takeConversationPaymentLaunch } from './paymentLaunch';

const waiting = () => get(pendingConversationPaymentLaunch);
beforeEach(clearConversationPaymentLaunch);

test('"Request payment" waits for the chat with that person, which takes it once', () => {
	queueConversationPaymentLaunch({ surface: 'payment_request', targetUserId: 'user-2', targetDbUserId: 2 });
	expect(takeConversationPaymentLaunch(waiting(), { id: 'user-3', dbUserId: 3 })).toBe(false);
	expect(takeConversationPaymentLaunch(waiting(), null)).toBe(false);
	expect(takeConversationPaymentLaunch(waiting(), { id: 'socket-9', dbUserId: 2 })).toBe(true);
	expect(waiting()).toBeNull();
	expect(takeConversationPaymentLaunch(waiting(), { id: 'user-2', dbUserId: 2 })).toBe(false);
});

test('one that waited longer than a minute opens nothing, whichever chat finds it', () => {
	for (const user of [{ id: 'user-2' }, null]) {
		queueConversationPaymentLaunch({ surface: 'payment_request', targetUserId: 'user-2' });
		expect(takeConversationPaymentLaunch(waiting(), user, waiting()!.requestedAt + 61_000)).toBe(false);
		expect(waiting()).toBeNull();
	}
});
