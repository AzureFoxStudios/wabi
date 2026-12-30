import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { clearConversationPaymentLaunch, paymentLaunchStep, pendingConversationPaymentLaunch, queueConversationPaymentLaunch } from './paymentLaunch';

const kai = { id: 'user-2', dbUserId: 2 };
const mayAsk = { loaded: true, canCreate: true };

test('"Request payment" waits for the right chat and for the server\'s word, then opens', () => {
	queueConversationPaymentLaunch({ surface: 'payment_request', targetUserId: 'user-2', targetDbUserId: 2 });
	const launch = get(pendingConversationPaymentLaunch);
	expect(paymentLaunchStep(launch, { id: 'user-3', dbUserId: 3 }, mayAsk)).toBe('none');
	expect(paymentLaunchStep(launch, null, mayAsk)).toBe('none');
	expect(paymentLaunchStep(launch, kai, { loaded: false, canCreate: false })).toBe('wait');
	expect(paymentLaunchStep(launch, kai, mayAsk)).toBe('open');
	expect(paymentLaunchStep(launch, { id: 'socket-9', dbUserId: 2 }, mayAsk)).toBe('open');
	clearConversationPaymentLaunch();
	expect(paymentLaunchStep(get(pendingConversationPaymentLaunch), kai, mayAsk)).toBe('none');
});

test('it says no where this account may not ask for money, and an old request opens nothing', () => {
	queueConversationPaymentLaunch({ surface: 'payment_request', targetUserId: 'user-2' });
	const launch = get(pendingConversationPaymentLaunch)!;
	expect(paymentLaunchStep(launch, kai, { loaded: true, canCreate: false })).toBe('refuse');
	expect(paymentLaunchStep(launch, kai, mayAsk, launch.requestedAt + 61_000)).toBe('drop');
	expect(paymentLaunchStep(launch, null, mayAsk, launch.requestedAt + 61_000)).toBe('drop');
	clearConversationPaymentLaunch();
});
