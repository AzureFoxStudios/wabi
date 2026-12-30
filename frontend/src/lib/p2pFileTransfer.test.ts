import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { FakePeer, installFakeLine, settled } from '../../test/fakeDataLine';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
/** What reached the disk of this device. */
const saved: { name: string; text: Promise<string> }[] = [];
mock.module('./workspaces/fileExport', () => ({
	saveToComputer: async (name: string, blob: Blob) => {
		saved.push({ name, text: blob.text() });
		return 'download-requested';
	}
}));
installFakeLine();

const { acceptFileTransfer, activeTransfers, handleP2PIncomingOffer, transferHistory } = await import('./p2pFileTransfer');

/** A connection to the server that writes down what it is given. */
function line() {
	const said: { event: string; data: any }[] = [];
	return { id: 'socket-1', said, emit: (event: string, data: any) => void said.push({ event, data }) };
}
const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const row = (id: string) => get(activeTransfers).find((transfer) => transfer.id === id);
const filed = (id: string) => get(transferHistory).find((entry) => entry.transfer.id === id)?.transfer;

/** An offer from somebody else, accepted here, with their channel open. */
async function receiving(id: string, file: { name: string; size: number }) {
	const socket = line();
	handleP2PIncomingOffer({ transferId: id, senderId: 'user-2', senderUsername: 'kai', fileName: file.name, fileSize: file.size, offer: { type: 'offer', sdp: 'their offer' } });
	const accepted = acceptFileTransfer(socket, id);
	await settled();
	const pc = FakePeer.made.at(-1)!;
	pc.gathered();
	await accepted;
	const channel = pc.arrive();
	channel.receive({ type: 'file-meta', fileName: file.name, fileSize: file.size });
	return { socket, pc, channel };
}

beforeEach(() => {
	FakePeer.reset();
	saved.length = 0;
	activeTransfers.set([]);
	transferHistory.set([]);
});

describe('a file that comes straight from another device', () => {
	test('stays complete when the other side closes the connection afterwards', async () => {
		const { pc, channel } = await receiving('whole', { name: 'plan.txt', size: 5 });
		channel.receive(bytes('hello'));
		channel.receive({ type: 'file-complete' });
		await settled();
		expect(saved.map(({ name }) => name)).toEqual(['plan.txt']);
		expect(await saved[0].text).toBe('hello');
		expect(row('whole')?.status).toBe('complete');

		channel.onerror?.({});
		pc.state('failed');
		expect(row('whole')?.status).toBe('complete');
		expect(filed('whole')?.status).toBe('complete');
	});

	test('survives a short gap in the line', async () => {
		const { pc, channel } = await receiving('gap', { name: 'plan.txt', size: 5 });
		channel.receive(bytes('he'));
		pc.state('disconnected');
		expect(row('gap')?.status).toBe('transferring');
		pc.state('connected');
		channel.receive(bytes('llo'));
		channel.receive({ type: 'file-complete' });
		await settled();
		expect(await saved[0]?.text).toBe('hello');
	});
});
