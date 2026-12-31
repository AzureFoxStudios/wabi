import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { get } from 'svelte/store';
import { connect, type FixtureSocket } from '../../test/callCoreFixture';
import * as toast from './toast';

const calling = await import('./calling_impl_core');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { clearVoiceAdmissions, updateVoiceRestrictions } = await import('./voiceAdmissionState');

const said = spyOn(toast, 'showToast').mockImplementation(() => {});
const quiet = spyOn(console, 'error').mockImplementation(() => {});
const picker = navigator.mediaDevices.getDisplayMedia, browser = navigator.userAgent, secure = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
const LINUX_APP = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15';
const pick = (answer: () => Promise<MediaStream>) => { navigator.mediaDevices.getDisplayMedia = answer; };
const refuse = (name: string, message: string) => pick(async () => { throw new DOMException(message, name); });
const engine = (userAgent: string) => Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
const words = () => said.mock.calls.map(call => call[0]);

/** This server lets nobody share a screen, with these words. */
function refusing(socket: FixtureSocket, error: string): void {
	const emit = socket.emit.bind(socket);
	socket.emit = (event: string, data: any) => {
		if (event !== 'start-screen-share') return emit(event, data);
		queueMicrotask(() => socket.receive('screen-share-error', { requestId: data.requestId, channelId: data.channelId, error }));
		return socket;
	};
}

/** Presses "Share screen" in a voice room. */
async function share(before: (socket: FixtureSocket) => void = () => {}): Promise<FixtureSocket> {
	const socket = connect();
	await calling.joinVoiceChannel(socket as never, 'room');
	before(socket);
	said.mockClear();
	await calling.startScreenShare(socket as never);
	return socket;
}

beforeEach(() => { said.mockClear(); });
afterEach(async () => {
	pick(picker);
	engine(browser);
	if (secure) Object.defineProperty(globalThis, 'isSecureContext', secure);
	else Reflect.deleteProperty(globalThis, 'isSecureContext');
	clearVoiceAdmissions();
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
});
afterAll(() => { said.mockRestore(); quiet.mockRestore(); });

describe('a screen that is not shared says why', () => {
	test('the Linux app: the engine says the same for a desktop without a picker and for a closed one, so the words fit both', async () => {
		engine(LINUX_APP);
		refuse('OverconstrainedError', 'Invalid constraint');
		await share();
		expect(words()).toEqual([expect.stringMatching(/If nothing asked you which one.*Chrome or Firefox/)]);
		expect(get(calling.isSharing)).toBe(false);
	});

	test('a browser that gets no picture: not the words of the engine', async () => {
		for (const [name, message] of [['NotReadableError', 'Could not start video source'], ['AbortError', 'Timeout starting video source']]) {
			refuse(name, message);
			await share();
			expect(words()).toEqual([expect.stringContaining('gets no picture of your screen')]);
		}
	});

	test('a picture that does not get into the call is not blamed on the computer', async () => {
		pick(async () => new MediaStream());
		await share();
		expect(words()).toEqual([expect.stringContaining('get through to the call')]);
	});

	test('the server says no: with the rule of the room that is the reason, or at least who said it', async () => {
		await share(socket => { updateVoiceRestrictions('room', { serverMuted: true, mutedIn: [{ channelId: 'room' }] }); refusing(socket, 'You are muted'); });
		expect(words()).toEqual([expect.stringMatching(/^The server doesn’t let you share your screen here\. Staff muted you in this room/)]);
		clearVoiceAdmissions();
		await share(socket => refusing(socket, 'Screen share call access denied'));
		expect(words()).toEqual(['The server doesn’t let you share your screen here.']);
	});

	test('a place without screen sharing: the address is the reason only when it is http', async () => {
		pick(undefined as never);
		for (const [https, reason] of [[false, 'starts with http.'], [true, 'in a browser on a computer']] as const) {
			Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: https });
			await share();
			expect(words()).toEqual([expect.stringContaining(reason)]);
		}
	});

	test('somebody who closes the picker hears nothing, and can share after that', async () => {
		refuse('NotAllowedError', 'Permission denied by user');
		const socket = await share();
		expect(words()).toEqual([]);
		pick(picker);
		await calling.startScreenShare(socket as never);
		expect(get(calling.isSharing)).toBe(true);
	});
});
