import { expect, mock, test } from 'bun:test';
import './prism'; // First: with the half-made page of the fixture around it, the highlighter takes it for a browser.
import { connect, settle } from '../../test/callCoreFixture';

// What the live connection passes on about files that go straight from one device to another.

const heard: string[] = [];
const hears = (what: string) => () => void heard.push(what);
mock.module('./p2pFileTransfer', () => ({ handleP2PIncomingOffer: hears('offer'), handleP2PRefused: hears('refused'), handleP2PAnswer: hears('answer'), handleP2PIceCandidate: hears('way') }));
const { SocketManager } = await import('./socketConnectionCore');

const words = { transferId: 't1', senderId: 'user-2', senderUsername: 'kai', offer: { type: 'offer', sdp: '' }, answer: { type: 'answer', sdp: '' }, candidate: {} };

test('what comes for somebody is theirs: whoever signs in while the part for it is still loading does not get it', async () => {
	for (const stays of [true, false]) {
		heard.length = 0;
		const socket = connect();
		const manager = new SocketManager() as any;
		manager.socketInstance = socket;
		manager.bindStateEventListeners(socket);
		for (const event of ['p2p-offer', 'p2p-error', 'p2p-answer', 'p2p-ice-candidate']) socket.receive(event, words);
		if (!stays) manager.socketInstance = null;
		await settle();
		expect(heard.sort()).toEqual(stays ? ['answer', 'offer', 'refused', 'way'] : []);
	}
});
