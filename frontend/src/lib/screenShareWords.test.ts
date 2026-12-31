import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { get } from 'svelte/store';
import { connect } from '../../test/callCoreFixture';
import * as toast from './toast';

const calling = await import('./calling_impl_core');
const { disconnectWabidbCall } = await import('./callingWabidb');

const said = spyOn(toast, 'showToast').mockImplementation(() => {});
const quiet = spyOn(console, 'error').mockImplementation(() => {});
const picker = navigator.mediaDevices.getDisplayMedia;
const refuse = (name: string, message: string) => { navigator.mediaDevices.getDisplayMedia = async () => { throw new DOMException(message, name); }; };
const words = () => said.mock.calls.map(call => call[0]);

beforeEach(() => { said.mockClear(); });
afterEach(async () => {
	navigator.mediaDevices.getDisplayMedia = picker;
	delete (globalThis as { __TAURI__?: unknown }).__TAURI__;
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
});
afterAll(() => { said.mockRestore(); quiet.mockRestore(); });

describe('a screen that cannot be shared says why', () => {
	async function share() {
		const socket = connect();
		await calling.joinVoiceChannel(socket as never, 'room');
		said.mockClear();
		await calling.startScreenShare(socket as never);
		return socket;
	}

	test('the app on a desktop where apps cannot share one: where it does work', async () => {
		(globalThis as { __TAURI__?: unknown }).__TAURI__ = {};
		refuse('OverconstrainedError', 'Invalid constraint');
		await share();
		expect(words()).toHaveLength(1);
		expect(words()[0]).toContain('Chrome or Firefox');
		expect(get(calling.isSharing)).toBe(false);
	});

	test('a browser that gets no picture: no words of the engine, and not the ones for the app', async () => {
		refuse('NotReadableError', 'Could not start video source');
		await share();
		expect(words()).toHaveLength(1);
		expect(words()[0]).toContain('choose a single window');
	});

	test('somebody who closes the picker hears nothing, and can share after that', async () => {
		refuse('NotAllowedError', 'Permission denied by user');
		const socket = await share();
		expect(words()).toEqual([]);
		navigator.mediaDevices.getDisplayMedia = picker;
		await calling.startScreenShare(socket as never);
		expect(get(calling.isSharing)).toBe(true);
	});
});
