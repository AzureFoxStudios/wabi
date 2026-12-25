import { afterEach, describe, expect, jest, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, FixtureWebSocket, connect, liveTracks, pass, settle, speak, type FixtureSocket } from '../../test/callCoreFixture';

const calling = await import('./calling_impl_core');
const { groupMembership } = await import('./groupAccess');
const { disconnectWabidbCall } = await import('./callingWabidb');

afterEach(async () => {
	jest.useRealTimers();
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
	calling.voiceTransmitMode.set('primary');
	FixturePeer.all.length = 0;
});

describe('a screen shown from browser to browser in a voice room', () => {
	/** Shows the own screen to these people and gets one from each of them. */
	async function share(socket: FixtureSocket, room: string, people: string[]) {
		await calling.startScreenShare(socket as never);
		const shown = new Map<string, FixturePeer[]>();
		for (const person of people) {
			const before = FixturePeer.all.length;
			await calling.createScreenShareOffer(socket as never, person);
			await calling.handleScreenShareOffer(socket as never, person, person, { type: 'offer', sdp: '' }, room, 'theirs');
			shown.set(person, FixturePeer.all.slice(before));
			expect(shown.get(person)).toHaveLength(2);
		}
		return shown;
	}
	const open = (peers?: FixturePeer[]) => peers?.map(peer => peer.connectionState !== 'closed');

	test('somebody who leaves or is removed neither sees nor shows one any more', async () => {
		const socket = connect();
		await calling.joinVoiceChannel(socket as never, 'room');
		const shown = await share(socket, 'room', ['user-2', 'user-3']);
		calling.handleVoiceParticipantLeft('user-2', 'another-room');
		expect(open(shown.get('user-2'))).toEqual([true, true]);
		calling.handleVoiceParticipantLeft('user-2', 'room');
		expect(open(shown.get('user-2'))).toEqual([false, false]);
		// The others go on seeing it, and it is still being shown.
		expect(open(shown.get('user-3'))).toEqual([true, true]);
		expect(get(calling.isSharing)).toBe(true);
	});
});

/** Every way into a call from a voice room. */
const relay = { primary: 'wabidb', fallback: null } as const;
const ways: Record<string, (socket: FixtureSocket, video?: boolean) => Promise<void>> = {
	'a call I make': async (socket, video = false) => {
		await calling.startCall(socket as never, 'user-2', video, { scope: 'dm', displayName: 'Ann' });
		calling.beginEstablishedDirectCall();
		await calling.createCallOffer(socket as never, 'user-2', 'Ann', { plan: relay });
	},
	'a call I answer': async (socket, video = false) => {
		calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: video, routes: ['wabidb'] });
		await calling.answerCall(socket as never, 'user-2', video);
	},
	'a group call': async (socket, video = false) => {
		const starting = calling.startGroupCall(socket as never, 'group', 'Group', video);
		await settle();
		socket.receive('group-call-started', { ...socket.all('call-initiate').at(-1), established: true });
		await starting;
	}
};
/** In a voice room, with a group that can be called. */
async function room(): Promise<FixtureSocket> {
	const socket = connect();
	groupMembership.beginConnection();
	const realm = groupMembership.realm()!;
	groupMembership.apply({ id: 'group', name: 'Group', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' } as never, realm);
	groupMembership.finishInit(realm);
	await calling.joinVoiceChannel(socket as never, 'room');
	return socket;
}
/** Where one page of sound from the microphone goes. */
async function heardIn(socket: FixtureSocket): Promise<string[]> {
	await settle();
	const before = socket.all('wabidb-media').length;
	speak();
	return socket.all('wabidb-media').slice(before).map(page => page.sessionId);
}

describe('a call taken from a voice room', () => {
	for (const [what, begin] of Object.entries(ways)) {
		test(`${what}: the room does not hear it`, async () => {
			const socket = await room();
			expect(await heardIn(socket)).toEqual(['channel:room']);
			await begin(socket);
			expect(await heardIn(socket)).toEqual([what === 'a group call' ? 'channel:group' : 'dm:user-1:user-2']);
			calling.endCall(socket as never);
			expect(await heardIn(socket)).toContain('channel:room');
		});

		test(`${what}: after hanging up nothing of the microphone or the camera goes there`, async () => {
			const socket = await room();
			await begin(socket, true);
			calling.endCall(socket as never);
			expect(await heardIn(socket)).toEqual(['channel:room']);
			expect({ cameras: liveTracks('video'), off: get(calling.isVideoOff) }).toEqual({ cameras: 0, off: true });
		});
	}

	test('and nothing connects it again later', async () => {
		jest.useFakeTimers();
		const socket = await room();
		await ways['a call I make'](socket);
		calling.endCall(socket as never);
		const joins = socket.all('join-wabidb-call').length;
		FixtureWebSocket.now!.drop();
		await pass(12);
		expect(socket.all('join-wabidb-call').slice(joins)).toEqual([]);
		expect(await heardIn(socket)).not.toContain('dm:user-1:user-2');
	});
});
