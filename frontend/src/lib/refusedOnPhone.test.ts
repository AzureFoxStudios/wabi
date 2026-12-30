/** What a call says in the Android app when the phone gives it no microphone or no camera. */
import { afterEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { connect } from '../../test/callCoreFixture';

mock.module('$lib/tauri-platform', () => ({ getTauriPlatform: () => 'android', isDesktopTauri: () => false, isMobileTauri: () => true, isTauriRuntime: () => true, isMainWindow: () => true }));
const { answerCall, callOfflineNotice, cleanupAllConnections, incomingCall, startCall } = await import('./calling');
const { dmCallStartError } = await import('./dm/dmConversationCopy');
const { toasts } = await import('./toast');

const { getUserMedia } = navigator.mediaDevices;
afterEach(() => { navigator.mediaDevices.getUserMedia = getUserMedia; incomingCall.set(null); cleanupAllConnections(); toasts.clear(); });

const calls = {
	start: () => startCall(connect() as never, 'user-2', true, { scope: 'dm', displayName: 'Ann' }),
	answer: () => { incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: true, ringId: 'ring' }); return answerCall(connect() as never, 'user-2', true); }
};
for (const [refused, words] of [['audio', 'microphone'], ['video', 'camera']] as const) for (const [name, call] of Object.entries(calls)) {
	test(`${name} a video call, the ${words} is refused: it is named, once, and the connection is not blamed`, async () => {
		navigator.mediaDevices.getUserMedia = async (wanted) => {
			if (wanted?.[refused]) throw new DOMException('Permission denied', 'NotAllowedError');
			return getUserMedia(wanted);
		};
		const error = await call().then(() => null, (error: unknown) => error);
		const said = `Wabi may not use the ${words}. Allow it in your phone's settings: Apps › Wabi › Permissions.`;
		// The private chat says it, too, and the same words show once.
		expect(dmCallStartError(error, true)).toBe(said);
		const { current, queued } = toasts.snapshot();
		expect([current?.message, queued.length, get(callOfflineNotice)]).toEqual([said, 0, null]);
	});
}
