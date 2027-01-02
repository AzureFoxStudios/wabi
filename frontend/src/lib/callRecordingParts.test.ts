import { describe, expect, test } from 'bun:test';
import { copyMayGo, dateForFileName, extensionFromMimeType, noRecorderHere, recordingFileName } from './callRecordingUtils';
import { mimeCandidates, PRESETS, type CallRecordingSnapshot } from './callRecordingTypes';
import { KEEP_UNSAVED_MS, sortLeft, type KeptRecording } from './callRecordingKeep';
import { noteAt, placeTiles, whoIsInThePicture } from './callRecordingVideo';
import { buildRenderTiles, type RenderTile } from './callRenderModel';
import { applyPick, emptyMemory, remember } from './callTileOrder';
import { lengthSpotIn, roomForLength, withLength } from './webmLength';

const at = new Date(2026, 11, 30, 16, 5).getTime();

describe('the file', () => {
	test('its name says what it is', () => {
		expect(dateForFileName(at)).toBe('2026-12-30 16.05');
		expect(recordingFileName('Wabi call with Bob', at, 'mp4')).toBe('Wabi call with Bob, 2026-12-30 16.05.mp4');
		expect(recordingFileName('Wabi call in ห้องนั่งเล่น', at, 'webm', 'my voice')).toBe('Wabi call in ห้องนั่งเล่น, 2026-12-30 16.05, my voice.webm');
	});

	test('whatever somebody is called, it is one plain name', () => {
		for (const name of ['../../etc/x', 'a\\b:c*?"<>|', 'line\nbreak\u202egnp', 'x'.repeat(500), '']) {
			const file = recordingFileName(name, at, 'mp4', name);
			expect(file).not.toMatch(/[\/\\:*?"<>|\n\u202e]/);
			expect(file.length).toBeLessThan(140);
			expect(file.endsWith('.mp4')).toBe(true);
		}
	});

	test('MP4 only with H.264 and AAC in it; everything else is called what it is', () => {
		const all = mimeCandidates('video', PRESETS.class);
		expect(all.slice(0, 2).every((type) => /mp4;codecs=avc1\..*mp4a/.test(type))).toBe(true);
		expect(all.findIndex((type) => type.includes('webm'))).toBeLessThan(all.indexOf('video/mp4'));
		expect(mimeCandidates('video', PRESETS.creator)[0]).toContain('avc1.640028');
		expect(['video/mp4;codecs=avc1', 'video/webm;codecs=vp9,opus'].map((type) => extensionFromMimeType('video', type))).toEqual(['mp4', 'webm']);
		expect(['audio/mp4', 'audio/webm', 'audio/ogg'].map((type) => extensionFromMimeType('audio', type))).toEqual(['m4a', 'webm', 'ogg']);
	});
});

test('the Linux app says beforehand that it can\'t record, though it has a recorder', () => {
	const had = [globalThis.MediaRecorder, globalThis.AudioContext];
	Object.assign(globalThis, { MediaRecorder: class {}, AudioContext: class {} });
	try {
		expect(noRecorderHere(true, true)).toBe('recording.cant_linux_app');
		expect(noRecorderHere(true, false)).toBe('recording.cant_browser');
		expect(noRecorderHere(false, true)).toBeNull();
		Object.assign(globalThis, { MediaRecorder: undefined });
		expect(noRecorderHere(false, true)).toBe('recording.cant_browser');
	} finally { Object.assign(globalThis, { MediaRecorder: had[0], AudioContext: had[1] }); }
});

describe('what a closed page left behind', () => {
	const note = (id: string, over: Partial<KeptRecording> = {}): KeptRecording => ({ id, owner: 'me', fileName: `${id}.webm`, mimeType: 'video/webm', startedAt: at, lastAt: at, parts: 3, saved: false, ...over });
	const now = at + 60_000;

	test('is offered to the one who recorded, and to nobody else', () => {
		const { offer, drop } = sortLeft([note('mine'), note('theirs', { owner: 'you' })], 'me', now, new Set());
		expect(offer.map((one) => one.id)).toEqual(['mine']);
		expect(drop).toEqual([]);
	});

	test('what is saved, empty or a week old goes; what another tab is recording stays', () => {
		const { offer, drop } = sortLeft([note('saved', { saved: true }), note('empty', { parts: 0 }), note('old', { lastAt: now - KEEP_UNSAVED_MS - 1 }), note('running')], 'me', now, new Set(['running']));
		expect(offer).toEqual([]);
		expect(drop.map((one) => one.id)).toEqual(['saved', 'empty', 'old']);
	});

	test('the latest comes first: the one that was cut off just now', () => {
		expect(sortLeft([note('before', { startedAt: now - 60_000 }), note('cut off', { startedAt: now - 9_000 })], 'me', now, new Set()).offer.map((one) => one.id)).toEqual(['cut off', 'before']);
	});

	test('without locks, a recording that got a piece just now is still running', () => {
		expect(sortLeft([note('running', { lastAt: now - 2_000 })], 'me', now, null)).toEqual({ offer: [], drop: [] });
	});
});

test('the next recording only clears what is surely in a file', () => {
	const file = { id: 'a', fileName: 'a.webm', blob: new Blob(), path: null, saved: true };
	expect(copyMayGo({ leftBehind: false, files: [file, { ...file, path: '/a.webm' }] })).toBe(true);
	expect(copyMayGo({ leftBehind: false, files: [file, { ...file, saved: false }] })).toBe(false);
	// The app stopped in the middle: the file in the folder may lack the end.
	expect(copyMayGo({ leftBehind: true, files: [{ ...file, path: '/a.webm' }] })).toBe(false);
	expect(copyMayGo({ leftBehind: true, files: [file] })).toBe(true);
});

describe('the picture', () => {
	const stream = (kind = 'video') => ({ getVideoTracks: () => (kind === 'video' ? [{}] : []), getAudioTracks: () => [] }) as unknown as MediaStream;
	const snapshot = (over: Partial<CallRecordingSnapshot>): CallRecordingSnapshot => ({
		activeCalls: [], screenShares: [], isInCall: true, isSharing: false, isMuted: false, isVideoOff: true, isLocalSpeaking: false, speaking: new Set(), localStream: stream('audio'), localScreenStream: null,
		sessionIds: ['direct:user-2'], people: [{ userId: 'user-2', username: 'Bob' }], myName: 'Ann', remoteVideo: new Map(), pictureNotes: new Map(), localVideo: new Map(), tiles: emptyMemory(), ...over
	});
	const tiles = (over: Partial<CallRecordingSnapshot>) => { const { participants, shares } = whoIsInThePicture(snapshot(over)); return buildRenderTiles(participants, shares).map((tile) => [tile.label, tile.kind, tile.stream]); };

	test('a call over the server: both cameras and the other one\'s screen', () => {
		const [ann, bob, screen] = [stream(), stream(), stream()];
		expect(tiles({ localVideo: new Map([['camera', ann]]), remoteVideo: new Map([['user-2:camera', bob], ['user-2:screen', screen]]) })).toEqual([
			["Bob's Screen", 'screen', screen], ['Ann', 'video', ann], ['Bob', 'video', bob]
		]);
	});

	test('my own screen over the server, and somebody without a camera is there by name', () => {
		const screen = stream();
		expect(tiles({ localVideo: new Map([['screen', screen]]) }).map(([label, kind]) => [label, kind])).toEqual([['Ann', 'avatar'], ['Bob', 'avatar'], ["Ann's Screen", 'screen']]);
	});

	test('a picture a weak line holds up keeps its place and says so', () => {
		const [bob, screen] = [stream(), stream()], still = { words: 'still picture', blank: false }, none = { words: 'no picture', blank: true };
		const now = snapshot({ remoteVideo: new Map([['user-2:camera', bob], ['user-2:screen', screen]]), pictureNotes: new Map([['user-2:camera', none], ['user-2:screen', still]]) });
		const { participants, shares } = whoIsInThePicture(now);
		expect(buildRenderTiles(participants, shares).map((tile) => [tile.label, tile.kind, noteAt(tile, now)])).toEqual([
			['Ann', 'avatar', undefined], ["Bob's Screen", 'screen', still], ['Bob', 'video', none]
		]);
	});

	test('a direct connection: nobody is there twice', () => {
		const bob = stream();
		const call = { userId: 'user-2', username: 'Bob', stream: bob, isVideoEnabled: true, isAudioEnabled: true, isSpeaking: false };
		expect(tiles({ activeCalls: [call] })).toEqual([['Ann', 'avatar', expect.anything()], ['Bob', 'video', bob]]);
	});

	test('a direct connection that broke leaves no last picture; the one over the server is taken if there is one', () => {
		const [bob, relayed] = [stream(), stream()];
		const call = { userId: 'user-2', username: 'Bob', stream: bob, isDown: true, isVideoEnabled: true, isAudioEnabled: true, isSpeaking: false };
		expect(tiles({ activeCalls: [call] }).map(([label, kind]) => [label, kind])).toEqual([['Ann', 'avatar'], ['Bob', 'avatar']]);
		expect(tiles({ activeCalls: [call], remoteVideo: new Map([['user-2:camera', relayed]]) })).toContainEqual(['Bob', 'video', relayed]);
	});
});

describe('where everybody is in the picture', () => {
	const people = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `${i}`, kind: 'video' }) as RenderTile);

	test('nobody is outside it or behind somebody else, however many they are', () => {
		for (const room of [{ width: 1280, height: 720 }, { width: 1920, height: 1080 }]) for (const heroes of [0, 1, 2]) for (const others of [0, 1, 3, 7, 8, 9, 15, 30]) {
			if (heroes + others === 0) continue;
			const { tiles, more } = placeTiles(people(heroes + others), { ...emptyMemory(), picked: people(heroes).map(({ id }) => id) }, room);
			expect([tiles.length, more]).toEqual([heroes + others, null]);
			tiles.forEach((a, i) => {
				expect([a.x >= 0, a.y >= 0, a.x + a.width <= room.width, a.y + a.height <= room.height, a.width >= 80, a.height >= 40]).toEqual(Array(6).fill(true));
				for (const b of tiles.slice(i + 1)) expect(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
			});
		}
	});

	test('whoever this person picked is the biggest in the recording, too', () => {
		const tiles = people(5), memory = applyPick(remember(emptyMemory(), tiles.map(({ id }) => ({ id, kind: 'camera' })), 0), '3');
		const sizes = placeTiles(tiles, memory, { width: 1280, height: 720 }).tiles.map(({ id, width, height }) => [id, width * height] as const).sort(([, a], [, b]) => b - a);
		expect(sizes[0][0]).toBe('3');
		expect(sizes[0][1]).toBeGreaterThan(sizes[1][1] * 1.5);
	});
});

describe('the length of a .webm', () => {
	// What Chromium writes first: EBML, a Segment without a size, Info (scale, app), the start of Tracks.
	const info = [0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40, 0x4d, 0x80, 0x82, 0x41, 0x42];
	const start = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x83, 1, 2, 3, 0x18, 0x53, 0x80, 0x67, 0x01, 255, 255, 255, 255, 255, 255, 255, 0x15, 0x49, 0xa9, 0x66, 0x80 + info.length, ...info, 0x16, 0x54, 0xae, 0x6b, 0x82, 9, 9]);

	test('gets its place in the first piece and is written there at the end', async () => {
		const room = roomForLength(start)!;
		expect([...room.first.slice(-7)]).toEqual([...start.slice(-7)]);
		const file = new Blob([room.first, 'pictures'], { type: 'video/webm' });
		const again = await lengthSpotIn(file);
		expect(again?.at).toBe(room.spot.at);
		for (const spot of [room.spot, again!]) {
			const done = withLength(file, spot, 90_000), bytes = new Uint8Array(await done.arrayBuffer());
			expect([done.size, done.type]).toEqual([file.size, 'video/webm']);
			expect([...bytes.slice(spot.at, spot.at + 3)]).toEqual([0x44, 0x89, 0x88]);
			expect(new DataView(bytes.buffer).getFloat64(spot.at + 3)).toBe(90_000);
		}
	});

	test('Firefox leaves a zero there: that is filled, and nothing moves', async () => {
		const zero = [0x44, 0x89, 0x88, 0, 0, 0, 0, 0, 0, 0, 0], head = [...start.slice(0, 20), 0x11, 0x4d, 0x9b, 0x74, 0x80];
		const first = new Uint8Array([...head, 0x15, 0x49, 0xa9, 0x66, 0x80 + info.length + zero.length, ...info.slice(0, 7), ...zero, ...info.slice(7), 9, 9]);
		const room = roomForLength(first)!, file = new Blob([room.first]);
		expect([...room.first]).toEqual([...first]);
		expect((await lengthSpotIn(file))?.at).toBe(room.spot.at);
		const bytes = new Uint8Array(await withLength(file, room.spot, 90_000).arrayBuffer());
		expect(new DataView(bytes.buffer).getFloat64(head.length + 5 + 7 + 3)).toBe(90_000);
		expect(bytes.length).toBe(first.length);
	});

	test('any other file stays as it is', async () => {
		expect(roomForLength(new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]))).toBeNull();
		expect(roomForLength(start.slice(0, 30))).toBeNull();
		expect(roomForLength(new Uint8Array())).toBeNull();
		expect(await lengthSpotIn(new Blob(['an mp4']))).toBeNull();
	});
});
