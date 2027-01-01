import { describe, expect, test } from 'bun:test';
import type { Call } from './calling';
import { buildActiveSpeakerLevels, buildParticipants, buildRenderTiles, buildWabidbAwareParticipants, comesStraight, mergeScreenShareEntries } from './callRenderModel';

function streamOf(label: string): MediaStream {
	return { __label: label, getTracks: () => [] } as unknown as MediaStream;
}

describe('who has a tile in a call', () => {
	const connected = { userId: 'user-2', username: 'Bob', stream: streamOf('voice of bob'), isAudioEnabled: true, isSpeaking: false } as unknown as Call;
	const known = [{ userId: 'user-2', username: 'Bob' }, { userId: 'user-3', username: 'Cat' }];

	test('everybody the call knows, once: with a connection of their own or over the server', () => {
		const people = buildParticipants([connected], true, null, true, known);
		expect(people.map((one) => [one.label, one.stream])).toEqual([['You', null], ['Bob', connected.stream], ['Cat', null]]);
		// Cat's voice comes over the server. Without this word a tile with no stream reads "Disconnected".
		expect(buildRenderTiles(people, []).map((tile) => Boolean(tile.listed))).toEqual([false, false, true]);
	});

	test('who speaks is marked, whichever way the voice comes', () => {
		const people = buildParticipants([connected], true, null, true, known);
		const marked = (...speaking: string[]) => buildActiveSpeakerLevels(people, [connected], false, false, false, new Set(speaking));
		expect(marked('user-3')).toEqual({ local: 0, 'user-2': 0, 'user-3': 1 });
		expect(marked('user-2')).toEqual({ local: 0, 'user-2': 1, 'user-3': 0 });
	});
});

describe('the camera of somebody who has two ways to this device', () => {
	const over = (server: boolean, direct: { camera: boolean; shows: boolean; isDown?: boolean }) => {
		const stream = { getVideoTracks: () => (direct.camera ? [{}] : []) } as unknown as MediaStream, relayed = streamOf('over the server');
		const call = { userId: 'user-2', username: 'Bob', stream, isDown: direct.isDown, isVideoEnabled: direct.shows, isAudioEnabled: true, isSpeaking: false };
		const [bob] = buildWabidbAwareParticipants(buildParticipants([call], false, null, true),
			new Map(server ? [['user-2:camera', relayed]] : [['user-3:camera', relayed]]), null, null, {});
		return [bob.hasVideo, bob.stream === relayed ? 'over the server' : 'direct'];
	};

	test('the direct one is taken while it shows something, otherwise the one over the server', () => {
		expect(over(true, { camera: true, shows: true })).toEqual([true, 'direct']);
		expect(over(true, { camera: true, shows: false })).toEqual([true, 'over the server']); // switched off there, but not here
		expect(over(true, { camera: false, shows: false })).toEqual([true, 'over the server']);
		expect(over(false, { camera: true, shows: false })).toEqual([false, 'direct']);
	});

	test('between two homes the direct way often never comes about, or it breaks: then the one over the server counts', () => {
		expect(over(true, { camera: true, shows: true, isDown: true })).toEqual([true, 'over the server']);
		expect(over(true, { camera: true, shows: true, isDown: false })).toEqual([true, 'direct']);
		expect(over(false, { camera: true, shows: true, isDown: true })).toEqual([true, 'direct']); // there is no other
	});

	test('a tile knows whether its picture comes straight, as the weak way through the server does not count then', () => {
		const camera = streamOf('from their computer'), relayed = streamOf('over the server'), server = new Map([['user-2:camera', relayed]]);
		const bob = (stream: MediaStream, extra: object = {}) => ({ id: 'user-2', label: 'Bob', isLocal: false, hasVideo: true, stream, ...extra });
		const straight = (person: object) => buildRenderTiles([person as never], []).map((tile) => comesStraight(tile, server))[0];
		expect(straight(bob(camera))).toBe(true);
		expect(straight(bob(relayed))).toBe(false);
		expect(straight(bob(camera, { isDown: true }))).toBe(false); // it waits for a picture, whichever way that comes
		expect(straight(bob(camera, { isLocal: true }))).toBe(false);
		expect(straight(bob(camera, { hasVideo: false }))).toBe(false);
	});
});

describe('mergeScreenShareEntries — cross-transport screen tiles', () => {
	test('wabidb screen streams map to stable-owner entries with roster labels', () => {
		const wabidb = new Map([
			['user-2:screen', streamOf('wabidb-2')],
			['user-3:camera', streamOf('cam-3')] // camera keys are not screen tiles
		]);
		const entries = mergeScreenShareEntries(wabidb, [], null, { 'user-2': 'Alice' });
		expect(entries.length).toBe(1);
		expect(entries[0].ownerId).toBe('user-2');
		expect(entries[0].label).toBe("Alice's Screen");
		expect(entries[0].isLocal).toBe(false);
		expect(entries[0].stream).toBe(wabidb.get('user-2:screen'));
	});

	test('P2P shares merge in with raw numeric ids normalized to stable form', () => {
		const p2pStream = streamOf('p2p-3');
		const entries = mergeScreenShareEntries(new Map(), [
			{ userId: '3', username: 'Bob', stream: p2pStream }
		], null);
		expect(entries.length).toBe(1);
		expect(entries[0].ownerId).toBe('user-3');
		expect(entries[0].label).toBe("Bob's Screen");
	});

	test('duplicate owner: the wabidb entry wins over the P2P entry', () => {
		const wabidbStream = streamOf('wabidb-2');
		const entries = mergeScreenShareEntries(
			new Map([['user-2:screen', wabidbStream]]),
			[{ userId: 'user-2', username: 'Alice', stream: streamOf('p2p-2') }],
			null
		);
		expect(entries.length).toBe(1);
		expect(entries[0].stream).toBe(wabidbStream);
	});

	test('local preview becomes a single "Your Screen" tile', () => {
		const local = streamOf('own');
		const entries = mergeScreenShareEntries(new Map(), [], local);
		expect(entries.length).toBe(1);
		expect(entries[0].isLocal).toBe(true);
		expect(entries[0].label).toBe('Your Screen');
		expect(entries[0].ownerId).toBe('local');
	});

	test('no local preview → no local tile', () => {
		expect(mergeScreenShareEntries(new Map(), [], null).length).toBe(0);
	});
});
