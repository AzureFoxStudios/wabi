import { beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { connect } from '../../test/callCoreFixture';
import { back, engineOf, lose, openPage, rows, server, settle, sockets } from '../../test/lineFixture';

const { sendMessage } = await import('./messageStore');
const { SocketManager } = await import('./socketConnectionCore');
const { connected } = await import('./socketConnectionState');
beforeEach(() => { server.run = 'one'; });

test('whoever asks for the end of a connection gets it, however young the connection is', () => {
	const socket = connect();
	const manager = new SocketManager() as any;
	Object.assign(manager, { socketInstance: socket, state: 'connected', lastConnected: Date.now() });
	manager.disconnect();
	expect([manager.socketInstance, socket.connected, manager.getState()]).toEqual([null, false, 'disconnected']);
});

/** The websocket has answered, polling has stopped, and then the websocket is gone. */
const breakOff = async (line = sockets.at(-1)!) => {
	engineOf(line).says('upgrading');
	engineOf(line).says('upgradeError', new Error('probe error: transport closed'));
	await settle();
};

test('a websocket that breaks off before it took over ends the line, and what was sent into the gap goes over the next one', async () => {
	const line = await openPage();
	engineOf(line).says('upgrading');
	await sendMessage('hall', 'into the gap');
	engineOf(line).says('upgradeError', new Error('probe error: transport closed'));
	await settle();
	expect([get(connected), line.connected]).toEqual([false, false]);
	const next = await back();
	expect(next).not.toBe(line);
	expect(next.all('message')).toEqual(line.all('message'));
	expect(rows().map(({ text }) => text)).toEqual(['into the gap']);
});

test('a websocket that never answers, or a line that has ended already, changes nothing', async () => {
	const line = await openPage();
	engineOf(line).says('upgradeError', new Error('probe error: websocket error'));
	await settle();
	expect([get(connected), sockets.length]).toEqual([true, 1]);
	engineOf(line).says('upgrading');
	engineOf(line).says('upgrade', { name: 'websocket' });
	engineOf(line).says('upgradeError', new Error('late'));
	expect([get(connected), sockets.length]).toEqual([true, 1]);
	await lose();
	const next = await back();
	engineOf(line).says('upgrading');
	engineOf(line).says('upgradeError', new Error('an old one'));
	expect([get(connected), next.connected, sockets.length]).toEqual([true, true, 2]);
});

test('where it breaks off twice in a row the next line stays with polling, and the one after it tries again', async () => {
	await openPage();
	const upgrades = () => sockets.map((line) => engineOf(line).options.upgrade);
	await breakOff(); await back();
	await breakOff(); await back();
	expect(upgrades()).toEqual([true, true, false]);
	await lose(); await back();
	await breakOff(); await back();
	expect(upgrades()).toEqual([true, true, false, true, true]);
	// One that gets through counts anew.
	engineOf(sockets.at(-1)!).says('upgrading');
	engineOf(sockets.at(-1)!).says('upgrade', { name: 'websocket' });
	await lose(); await back(); await breakOff(); await back();
	expect(upgrades().slice(5)).toEqual([true, true]);
});
