/** A call on a phone: the screen stays on for as long as the call goes on. */
import { afterAll, expect, test } from 'bun:test';
import { connect, settle } from '../../test/callCoreFixture';

/** What the app holds so that the screen stays on. */
let held = 0;
Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: {
	request: async () => { held++; return { release: async () => { held--; } }; }
} });

const calling = await import('./calling_impl_core');
const { disconnectWabidbCall } = await import('./callingWabidb');
afterAll(async () => { calling.cleanupAllConnections(); await disconnectWabidbCall(); });

test('the screen stays on during a call, and not after it', async () => {
	const socket = connect();
	expect(held).toBe(0);
	await calling.startCall(socket as never, 'user-2', false, { displayName: 'Ann' });
	calling.beginEstablishedDirectCall();
	await settle();
	expect(held).toBe(1);
	calling.endCall(socket as never);
	await settle();
	expect(held).toBe(0);
});
