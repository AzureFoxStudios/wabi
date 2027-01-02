import { afterEach, describe, expect, jest, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, FixtureTrack, FixtureWebSocket, connect, liveTracks, lose, pass, reconnect, settle, speak, tracks, type FixtureSocket } from '../../test/callCoreFixture';

const calling = await import('./calling_impl_core');
const { brokenShare } = await import('./callingScreenShare');
const { groupMembership } = await import('./groupAccess');
const { disconnectWabidbCall, serverWay } = await import('./callingWabidb');
const { callSessionManager } = await import('./callSessionManager');
const { microphoneOf } = await import('./peerMicrophone');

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

	test('the way to one of them fails for good: it is closed, and for the others nothing ends', async () => {
		const socket = connect();
		await calling.joinVoiceChannel(socket as never, 'room');
		const ways = [...(await share(socket, 'room', ['user-2', 'user-3'])).values()].map(([mine]) => mine);
		for (const way of ways) way.becomes('connected');
		ways[0].becomes('failed');
		expect([open(ways), get(calling.isSharing), get(brokenShare)]).toEqual([[false, true], true, null]);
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
/** With a group that can be called. */
function online(): FixtureSocket {
	const socket = connect();
	groupMembership.beginConnection();
	const realm = groupMembership.realm()!;
	groupMembership.apply({ id: 'group', name: 'Group', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' } as never, realm);
	groupMembership.finishInit(realm);
	return socket;
}
/** In a voice room, or only listening to it. */
async function room(listenOnly = false): Promise<FixtureSocket> {
	const socket = online();
	await calling.joinVoiceChannel(socket as never, 'room', { listenOnly });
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

		// A group call is let in again by the server first; audio-browser-smoke looks at that.
		if (what !== 'a group call') test(`${what}: a lost connection brings back both, and the microphone goes where it was`, async () => {
			const before = await room();
			await begin(before);
			const heard = await heardIn(before);
			lose(before);
			const socket = await reconnect();
			expect(socket.all('join-wabidb-call').map(join => join.sessionId).sort()).toEqual(['channel:room', ...heard].sort());
			expect(await heardIn(socket)).toEqual(heard);
			calling.endCall(socket as never);
			expect(await heardIn(socket)).toEqual(['channel:room']);
			expect(liveTracks('audio')).toBe(1);
		});

		test(`${what}: after hanging up nothing of the microphone or the camera goes there`, async () => {
			const socket = await room();
			await begin(socket, true);
			calling.endCall(socket as never);
			expect(await heardIn(socket)).toEqual(['channel:room']);
			expect({ cameras: liveTracks('video'), off: get(calling.isVideoOff) }).toEqual({ cameras: 0, off: true });
		});
	}

	test('a screen that somebody shows in the room is still there after the call', async () => {
		const socket = await room();
		await calling.handleScreenShareOffer(socket as never, 'user-3', 'Sam', { type: 'offer', sdp: '' }, 'room', 'theirs');
		const track = new FixtureTrack('video');
		(FixturePeer.all.at(-1) as unknown as RTCPeerConnection).ontrack!({ track, streams: [new MediaStream([track as never])] } as never);
		const shown = () => get(calling.screenShares).map(({ userId }) => userId);
		expect(shown()).toEqual(['user-3']);
		await ways['a call I make'](socket);
		calling.endCall(socket as never);
		expect(shown()).toEqual(['user-3']);
		track.stop();
	});

	test('a group call that nobody takes is over with the last no, and one that somebody took goes on', async () => {
		const socket = await room();
		const no = (stableUserId: string) => calling.handleGroupCallInviteCleared({ channelId: 'group', stableUserId });
		const now = () => ({ rings: get(calling.outgoingCall)?.status, calls: callSessionManager.list().map(({ id }) => id) });
		const call = async () => {
			const starting = calling.startGroupCall(socket as never, 'group', 'Group', false, { invitees: ['user-2', 'user-3'].map(stableUserId => ({ stableUserId, username: stableUserId })) });
			await settle();
			socket.receive('group-call-started', { ...socket.all('call-initiate').at(-1), established: false });
			await starting;
		};
		await call();
		no('user-2');
		expect(now()).toEqual({ rings: 'ringing', calls: ['room'] });
		no('user-3');
		expect(now()).toEqual({ rings: undefined, calls: ['room'] });
		expect(await heardIn(socket)).toEqual(['channel:room']);

		await call();
		await calling.handleGroupCallParticipantJoined(socket as never, { channelId: 'group', userId: 'user-2', username: 'Ann', stableUserId: 'user-2' });
		no('user-3');
		expect(now()).toEqual({ rings: undefined, calls: ['room', 'group'] });
	});

	test('a group call whose camera is unplugged while nothing is connected: it is off, and the button says so', async () => {
		const socket = await room();
		await ways['a group call'](socket, true);
		await settle();
		expect(get(calling.isVideoOff)).toBe(false);
		lose(socket);
		tracks.findLast(track => track.kind === 'video' && get(calling.localStream)!.getVideoTracks().includes(track as never))!.unplug();
		await settle();
		expect({ off: get(calling.isVideoOff), cameras: get(calling.localStream)!.getVideoTracks().length }).toEqual({ off: true, cameras: 0 });
	});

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

describe('a call, and a room this person only listens to', () => {
	const listens = (socket: FixtureSocket) => calling.joinVoiceChannel(socket as never, 'room', { listenOnly: true });
	/** What is on screen, whether the room is still heard, and how often the server was told that this person has left it. */
	const now = (socket: FixtureSocket) => ({ rooms: get(calling.listeningVoiceChannels), calls: callSessionManager.list().map(({ id }) => id), mode: get(calling.callMode), on: get(calling.isInCall),
		heard: Boolean(serverWay('room')), left: socket.all('voice-channel-unsubscribe').length });
	const goesOn = { rooms: ['room'], calls: ['room'], mode: 'channel' as const, on: true, heard: true, left: 0 };

	for (const [what, begin] of Object.entries(ways)) for (const before of [true, false]) {
		test(`${what}: whoever has listened ${before ? 'from before it' : 'since it began'} goes on after it`, async () => {
			const socket = online();
			if (before) await listens(socket);
			await begin(socket);
			if (!before) await listens(socket);
			calling.endCall(socket as never);
			await settle();
			expect(now(socket)).toEqual(goesOn);
			expect(await heardIn(socket)).toEqual([]); // and nobody there hears this person
		});
	}

	test('a call I answer that the server does not let me into: it goes on as well', async () => {
		const socket = await room(true);
		socket.refuses = 'dm:user-1:user-2';
		await expect(ways['a call I answer'](socket)).rejects.toThrow();
		await settle();
		expect(now(socket)).toEqual(goesOn);
	});

	test('the other one hangs up: it goes on as well', async () => {
		const socket = await room(true);
		await ways['a call I answer'](socket);
		calling.handleRemoteDirectCallEnded('user-2');
		await settle();
		expect(now(socket)).toEqual(goesOn);
	});
});

describe('the own mute in a voice room, and a call taken from it', () => {
	/** What the server holds for this person in the voice room. */
	const told = (socket: FixtureSocket) => socket.sent.filter(([event]) => ['voice-self-state', 'voice-channel-join', 'voice-channel-subscribe'].includes(event)).at(-1)![1].muted;

	for (const [what, begin] of Object.entries(ways)) {
		test(`${what}: muted before it, muted again after it, and the server knows`, async () => {
			const socket = await room();
			calling.toggleMute();
			await begin(socket);
			expect(get(calling.isMuted)).toBe(false);
			calling.endCall(socket as never);
			expect(get(calling.isMuted)).toBe(true);
			expect([told(socket), await heardIn(socket)]).toEqual([true, []]);
		});

		test(`${what}: a mute pressed in it ends with it, and the server knows`, async () => {
			const socket = await room();
			await begin(socket);
			calling.toggleMute();
			expect([told(socket), await heardIn(socket)]).toEqual([true, []]);
			calling.endCall(socket as never);
			expect(get(calling.isMuted)).toBe(false);
			expect([told(socket), await heardIn(socket)]).toEqual([false, ['channel:room']]);
		});
	}

	for (const listenOnly of [false, true]) test(`somebody whose voice goes to every room stays muted in ${listenOnly ? 'one they only listen to' : 'this one'} during the call, and after it`, async () => {
		calling.voiceTransmitMode.set('all-listening');
		const socket = await room(listenOnly);
		calling.toggleMute();
		await ways['a call I make'](socket);
		expect([told(socket), await heardIn(socket)]).toEqual([true, ['dm:user-1:user-2']]);
		// Pressed twice in the call: that is about the call.
		calling.toggleMute(); calling.toggleMute();
		expect([told(socket), await heardIn(socket)]).toEqual([true, ['dm:user-1:user-2']]);
		calling.endCall(socket as never);
		expect([get(calling.isMuted), told(socket), await heardIn(socket)]).toEqual([true, true, []]);
	});

	test('somebody whose voice goes to every room: to those they hear', async () => {
		calling.voiceTransmitMode.set('all-listening');
		const socket = await room(true);
		await ways['a call I make'](socket);
		expect(['room', 'room-2', undefined].map((where) => calling.shouldSendAudioToChannel(where))).toEqual([true, false, true]);
		await calling.handleCallOffer(socket as never, 'user-3', 'Ben', { type: 'offer', sdp: '' }, 'room-2');
		expect(microphoneOf(FixturePeer.all.at(-1) as never)?.track?.enabled).toBe(false);
	});

	test('a call that fails while it is answered gives the mute and the room back', async () => {
		const socket = await room();
		calling.toggleMute();
		socket.refuses = 'dm:user-1:user-2';
		await expect(ways['a call I answer'](socket, true)).rejects.toThrow();
		expect(get(calling.isMuted)).toBe(true);
		expect(liveTracks('video')).toBe(0);
		calling.toggleMute();
		expect([told(socket), await heardIn(socket)]).toEqual([false, ['channel:room']]);
	});

	test('deafened in the call: still muted after it', async () => {
		const socket = await room();
		await ways['a call I make'](socket);
		calling.toggleDeafen();
		calling.endCall(socket as never);
		expect([get(calling.isDeafened), get(calling.isMuted), told(socket)]).toEqual([true, true, true]);
	});

	test('muted by staff in the room during the call: the button says so after it', async () => {
		const socket = await room();
		await ways['a call I make'](socket);
		calling.handleVoiceRestrictions(socket as never, { channelId: 'room', serverMuted: true });
		expect(get(calling.isMuted)).toBe(false);
		calling.endCall(socket as never);
		expect(get(calling.isMuted)).toBe(true);
	});

	test('the room is left during the call: its mute goes with it, that of the call stays', async () => {
		const socket = await room();
		calling.toggleMute();
		await ways['a call I make'](socket);
		await calling.leaveVoiceChannel(socket as never, 'room');
		await calling.joinVoiceChannel(socket as never, 'room-2');
		expect([told(socket), get(calling.isMuted), await heardIn(socket)]).toEqual([false, false, ['dm:user-1:user-2']]);
	});

	test('a connection lost in the call: the room gets its own mute, not that of the call', async () => {
		for (const mutedInRoom of [true, false]) {
			const before = await room();
			if (mutedInRoom) calling.toggleMute();
			await ways['a group call'](before);
			if (!mutedInRoom) calling.toggleMute();
			lose(before);
			const socket = await reconnect();
			expect(socket.all('voice-channel-join').map(join => join.muted)).toEqual([mutedInRoom]);
			expect(get(calling.isMuted)).toBe(!mutedInRoom);
			calling.endCall(socket as never);
			expect([get(calling.isMuted), told(socket)]).toEqual([mutedInRoom, mutedInRoom]);
			calling.cleanupAllConnections();
			await disconnectWabidbCall();
		}
	});
});
