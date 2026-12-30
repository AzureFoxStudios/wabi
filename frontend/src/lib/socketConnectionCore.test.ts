import { expect, test } from 'bun:test';
import { connect } from '../../test/callCoreFixture';

const { SocketManager } = await import('./socketConnectionCore');

test('whoever asks for the end of a connection gets it, however young the connection is', () => {
	const socket = connect();
	const manager = new SocketManager() as any;
	Object.assign(manager, { socketInstance: socket, state: 'connected', lastConnected: Date.now() });
	manager.disconnect();
	expect([manager.socketInstance, socket.connected, manager.getState()]).toEqual([null, false, 'disconnected']);
});
