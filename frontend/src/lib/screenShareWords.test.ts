import { afterAll, afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { get } from 'svelte/store';
import { connect, FixturePeer, liveTracks, lose, pass, reconnect, settle, type FixtureSocket } from '../../test/callCoreFixture';
import { saidOff } from '../../test/picturesOverTheServer';
import * as serverUrl from './serverUrl';
import * as toast from './toast';

const calling = await import('./calling_impl_core');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { brokenShare, forgetBrokenShare, rejectScreenShare } = await import('./callingScreenShare');
const { setLivekitChannelid, setLivekitRoom } = await import('./callingLivekit');
const { sfuMediaActive } = await import('./callingStateStores');
const { groupMembership } = await import('./groupAccess');
const { clearVoiceAdmissions, updateVoiceRestrictions } = await import('./voiceAdmissionState');
const { callSocketDisconnected } = await import('./callSocketLifecycle');

const page = globalThis as any;
const said = spyOn(toast, 'showToast').mockImplementation(() => {});
const quiet = spyOn(console, 'error').mockImplementation(() => {});
const address = spyOn(serverUrl, 'getServerUrl');
const own = { screen: navigator.mediaDevices.getDisplayMedia, engine: navigator.userAgent, peer: page.RTCPeerConnection, address: serverUrl.getServerUrl(), secure: Object.getOwnPropertyDescriptor(page, 'isSecureContext') };
const LINUX_APP = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15';
let pickers = 0;
const pick = (answer: () => Promise<MediaStream>) => { navigator.mediaDevices.getDisplayMedia = () => { pickers++; return answer(); }; };
const refuse = (name: string, message: string) => pick(async () => { throw new DOMException(message, name); });
const engine = (userAgent: string) => Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
const secure = (value: boolean) => Object.defineProperty(page, 'isSecureContext', { configurable: true, value });
const muted = { serverMuted: true, mutedIn: [{ channelId: 'room' }] };
const words = () => said.mock.calls.map(call => call[0]);

/** What this server does with a question from the page. */
function answers(socket: FixtureSocket, question: string, answer: (data: any) => void): void {
	const emit = socket.emit.bind(socket);
	socket.emit = (event: string, data: any) => { if (event !== question) return emit(event, data); queueMicrotask(() => answer(data)); return socket; };
}
const refusing = (socket: FixtureSocket) => answers(socket, 'start-screen-share', ({ requestId, channelId }) => socket.receive('screen-share-error', { requestId, channelId, error: 'No' }));
const silent = (socket: FixtureSocket) => answers(socket, 'start-screen-share', () => {});

async function inRoom(): Promise<FixtureSocket> {
	const socket = connect();
	await calling.joinVoiceChannel(socket as never, 'room');
	return socket;
}
/** The app knows the group and calls it; until the server says it runs, it is coming up. */
function callGroup(socket: FixtureSocket): Promise<unknown> {
	groupMembership.beginConnection();
	const realm = groupMembership.realm()!;
	groupMembership.apply({ id: 'group', name: 'Group', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' } as never, realm);
	groupMembership.finishInit(realm);
	return calling.startGroupCall(socket as never, 'group', 'Group');
}
async function inGroupCall(): Promise<FixtureSocket> {
	const socket = connect(), starting = callGroup(socket);
	await settle();
	socket.receive('group-call-started', { ...socket.all('call-initiate').at(-1), established: true });
	await starting;
	return socket;
}
async function inPrivateCall(socket = connect()): Promise<FixtureSocket> {
	calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: false, routes: ['p2p'] });
	await calling.answerCall(socket as never, 'user-2', false);
	return socket;
}
/** The app itself lets go of a connection that has been silent for too long. */
function replace(socket: FixtureSocket): void {
	callSocketDisconnected(socket as never);
	socket.removeAllListeners();
	socket.disconnect();
}
const press = (socket: FixtureSocket | null) => { said.mockClear(); return calling.startScreenShare(socket as never); };
/** Presses "Share screen" in a voice room. */
async function share(before: (socket: FixtureSocket) => void = () => {}): Promise<FixtureSocket> {
	const socket = await inRoom();
	before(socket);
	await press(socket);
	return socket;
}

beforeEach(() => { pick(own.screen); pickers = 0; });
afterEach(async () => {
	jest.useRealTimers();
	navigator.mediaDevices.getDisplayMedia = own.screen;
	engine(own.engine);
	address.mockReturnValue(own.address);
	page.RTCPeerConnection = own.peer;
	for (const name of ['VideoEncoder', 'VideoDecoder', 'VideoFrame']) delete page[name];
	if (own.secure) Object.defineProperty(page, 'isSecureContext', own.secure);
	else delete page.isSecureContext;
	setLivekitRoom(null);
	setLivekitChannelid(null);
	sfuMediaActive.set(false);
	clearVoiceAdmissions();
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
});
afterAll(() => { said.mockRestore(); quiet.mockRestore(); address.mockRestore(); });

describe('before the picker: nobody chooses a screen that would go nowhere', () => {
	const notNow = 'isn’t connected right now', noCall = 'join a call or a voice room first';
	const linuxApp = () => { engine(LINUX_APP); delete page.RTCPeerConnection; };
	const cases: Record<string, [(socket: FixtureSocket) => unknown, string]> = {
		'in no call': [() => {}, noCall],
		'only listening to a room': [socket => calling.joinVoiceChannel(socket as never, 'room', { listenOnly: true }), noCall],
		'a call that still rings': [socket => calling.startCall(socket as never, 'user-2', false, { scope: 'dm', displayName: 'Ann' }), notNow],
		'a call that still rings, from a voice room': [async socket => {
			await calling.joinVoiceChannel(socket as never, 'room');
			await calling.startCall(socket as never, 'user-2', false, { scope: 'dm', displayName: 'Ann' });
		}, notNow],
		'a group call that is coming up': [socket => { void callGroup(socket).catch(() => {}); return settle(); }, notNow],
		'a line that is gone': [async socket => { await calling.joinVoiceChannel(socket as never, 'room'); lose(socket); }, notNow],
		'a line that is gone, in a group call': [async () => lose(await inGroupCall()), notNow],
		'a room where staff muted this person': [async socket => {
			await calling.joinVoiceChannel(socket as never, 'room');
			updateVoiceRestrictions('room', muted);
		}, 'Staff muted you in this room.'],
		'a room where only the owner and admins may speak': [async socket => {
			answers(socket, 'voice-channel-join', (data) => socket.receive('voice-channel-admitted', { ...data, listeningOnly: true, listenOnlyReason: 'room', listenOnlySpeakers: 'admins' }));
			await calling.joinVoiceChannel(socket as never, 'room');
		}, 'This room is listen-only. The owner and admins can speak here.'],
		'the Linux app, before the pictures have a way out of the room': [async socket => {
			linuxApp();
			for (const name of ['VideoEncoder', 'VideoDecoder', 'VideoFrame']) page[name] = class {};
			answers(socket, 'join-wabidb-call', () => {});
			void calling.joinVoiceChannel(socket as never, 'room').catch(() => {});
			await settle();
		}, notNow],
		'an app that can send no pictures at all': [async socket => { linuxApp(); await calling.joinVoiceChannel(socket as never, 'room'); }, 'can’t be sent that way from here'],
		'a private call that may only go through the server, in a browser that can send no pictures there': [async socket => {
			calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: false, routes: ['wabidb'] });
			await calling.answerCall(socket as never, 'user-2', false);
		}, 'can’t be sent that way from here'],
		'a phone': [() => { secure(true); navigator.mediaDevices.getDisplayMedia = undefined as never; }, 'in a browser on a computer'],
		'a page on plain http': [() => { secure(false); navigator.mediaDevices.getDisplayMedia = undefined as never; }, 'starts with http.']
	};
	for (const [what, [begin, reason]] of Object.entries(cases)) test(what, async () => {
		const socket = connect();
		await begin(socket);
		await press(socket);
		expect(words()).toEqual([expect.stringContaining(reason)]);
		expect(pickers).toBe(0);
	});

	test('no connection at all, while the app makes a new one', async () => {
		replace(await inRoom());
		await press(null);
		expect([words(), pickers]).toEqual([[expect.stringContaining(notNow)], 0]);
	});
});

describe('after the picker: a screen that is not shared says why', () => {
	test('the Linux app: its engine says the same for a desktop without a picker and for a closed one, so the words fit both', async () => {
		engine(LINUX_APP);
		refuse('OverconstrainedError', 'Invalid constraint');
		for (const [server, browserCan] of [['https://one.example', true], ['http://127.0.0.1:3001', true], ['http://192.168.1.5:3001', false]] as const) {
			await share(() => { address.mockReturnValue(server); });
			expect(words()).toEqual([expect.stringContaining('If you never got to pick one, the Wabi app can’t do it on this computer.')]);
			expect(words()[0].includes('Open Wabi in Chrome or Firefox'), server).toBe(browserCan);
			expect(get(calling.isSharing)).toBe(false);
			address.mockReturnValue(own.address);
		}
	});

	test('a browser that gets no picture: not the words of the engine', async () => {
		for (const [name, message] of [['NotReadableError', 'Could not start video source'], ['AbortError', 'Timeout starting video source'], ['NotAllowedError', 'Permission denied by system']]) {
			refuse(name, message);
			await share();
			expect(words()).toEqual([expect.stringContaining('gets no picture of your screen')]);
		}
	});

	test('a server that does not answer, or a room of LiveKit that takes nothing, is not blamed on the computer', async () => {
		jest.useFakeTimers();
		const socket = await inRoom();
		silent(socket);
		const sharing = press(socket);
		await pass(11);
		expect(await sharing).toBeNull();
		expect(words()).toEqual([expect.stringContaining('get through to the call')]);
		await share(() => livekit(new Error('publication timed out')));
		expect(words()).toEqual([expect.stringContaining('get through to the call')]);
	});

	/** This room runs over LiveKit, which refuses with that. */
	function livekit(error: Error, meanwhile = () => {}): void {
		setLivekitRoom({ localParticipant: { setScreenShareEnabled: async (on: boolean) => { if (on) { meanwhile(); throw error; } } } } as never);
		setLivekitChannelid('room');
		sfuMediaActive.set(true);
	}

	test('the server says no: with the rule that is the reason, and without a rule with the way back in', async () => {
		const rule = 'The server doesn’t let you share your screen here. Staff muted you in this room. Nobody hears you here until they lift it.';
		// Being deafened is never why.
		const meanwhile = (restrictions: object) => pick(() => { updateVoiceRestrictions('room', { ...restrictions }); return own.screen.call(navigator.mediaDevices); });
		meanwhile({ ...muted, serverDeafened: true, deafenedIn: [{ channelId: 'room' }] });
		await share(refusing);
		expect([words(), pickers, liveTracks('video')]).toEqual([[rule], 1, 0]);
		clearVoiceAdmissions();
		// LiveKit refuses by itself, before our server is asked.
		await share(() => livekit(Object.assign(new Error('failed to publish track, insufficient permissions'), { status: 403 }), () => updateVoiceRestrictions('room', muted)));
		expect(words()).toEqual([rule]);
		clearVoiceAdmissions();
		setLivekitRoom(null);
		pick(own.screen);
		await share(refusing);
		expect(words()).toEqual([expect.stringContaining('doesn’t see you in this call right now')]);
		expect(liveTracks('video')).toBe(0);
	});

	test('two listeners hear the server say no, in either order, and one message comes of it', async () => {
		let asked = '';
		await share(socket => { refusing(socket); socket.on('screen-share-error', ({ requestId }) => { asked = requestId; }); });
		rejectScreenShare(asked);
		expect(words()).toHaveLength(1);
		await share(socket => { refusing(socket); socket.on('screen-share-error', ({ requestId }) => rejectScreenShare(requestId)); });
		expect(words()).toHaveLength(1);
	});

	for (const [where, begin] of Object.entries({ 'a voice room': inRoom, 'a group call': inGroupCall, 'a private call': inPrivateCall })) {
		// The call window says it for as long as it is so, not a message that passes by.
		const told = () => [get(brokenShare), words()], broke: ReturnType<typeof told> = ['broken', []];

		test(`a line that breaks in ${where}: while a screen is picked, while the server is asked, and while the others see it`, async () => {
			let picked!: (screen: MediaStream) => void;
			pick(() => new Promise(resolve => { picked = resolve; }));
			let socket = await begin(), sharing = press(socket);
			lose(socket);
			expect(told()).toEqual([null, []]);
			picked(await own.screen.call(navigator.mediaDevices));
			await sharing;
			expect([told(), liveTracks('video')]).toEqual([broke, 0]);
			calling.cleanupAllConnections();

			pick(own.screen);
			socket = await begin();
			silent(socket);
			sharing = press(socket);
			await settle();
			lose(socket);
			await sharing;
			expect([told(), liveTracks('video')]).toEqual([broke, 0]);
			calling.cleanupAllConnections();

			socket = await begin();
			await press(socket);
			expect([get(calling.isSharing), told()]).toEqual([true, [null, []]]);
			lose(socket);
			await settle();
			expect([get(calling.isSharing), told(), liveTracks('video')]).toEqual([false, broke, 0]);
		});

		test(`the app lets go of a silent connection in ${where}: the shared screen ends, and the call window says so`, async () => {
			const socket = await begin();
			await press(socket);
			replace(socket);
			await settle();
			expect([get(calling.isSharing), told(), liveTracks('video')]).toEqual([false, broke, 0]);
			calling.stopScreenShare(socket as never);
			await settle();
			expect(told()).toEqual(broke);
		});

		test(`signing out while a screen is shared in ${where} is no broken line`, async () => {
			const socket = await begin();
			await press(socket);
			// The app lets go of the connection first, and the calls end right after it.
			replace(socket);
			calling.cleanupAllConnections();
			await settle();
			expect([get(calling.isSharing), told(), liveTracks('video')]).toEqual([false, [null, []], 0]);
		});

		test(`closing the picker in ${where} is an answer, also when the line broke meanwhile`, async () => {
			let close!: () => void;
			pick(() => new Promise((_, reject) => { close = () => reject(new DOMException('Permission denied by user', 'NotAllowedError')); }));
			const socket = await begin(), sharing = press(socket);
			lose(socket);
			close();
			await sharing;
			expect(told()).toEqual([null, []]);
		});
	}

	test('somebody who stops or hangs up hears nothing of a line that breaks right after it', async () => {
		for (const end of [calling.stopScreenShare, calling.endCall]) {
			// Taken from a voice room, so that hanging up leaves something behind.
			const socket = await inPrivateCall(await inRoom());
			await press(socket);
			expect(get(calling.isSharing)).toBe(true);
			end(socket as never);
			replace(socket);
			await settle();
			expect([get(calling.isSharing), get(brokenShare), words()]).toEqual([false, null, []]);
			calling.cleanupAllConnections();
		}
	});

	test('a screen shown in a voice room, with a private call on top by now: a broken line says so, and a Stop reaches the room', async () => {
		const shown = async () => {
			const socket = await inRoom();
			await press(socket);
			await inPrivateCall(socket);
			expect([get(calling.isSharing), words()]).toEqual([true, []]);
			return socket;
		};
		lose(await shown());
		await settle();
		expect([get(calling.isSharing), get(brokenShare), words()]).toEqual([false, 'broken', []]);
		calling.cleanupAllConnections();

		const socket = await shown();
		calling.stopScreenShare(socket as never);
		expect(socket.all('stop-screen-share')).toEqual([expect.objectContaining({ channelId: 'room' })]);
		expect([get(calling.isSharing), words()]).toEqual([false, []]);
	});

	test('a picker from before the line broke, answered while another screen is shared, says nothing about that one', async () => {
		let picked!: (screen: MediaStream) => void;
		pick(() => new Promise(resolve => { picked = resolve; }));
		const before = await inRoom(), old = press(before);
		lose(before);
		pick(own.screen);
		const socket = await reconnect();
		await press(socket);
		expect(get(calling.isSharing)).toBe(true);
		picked(await own.screen.call(navigator.mediaDevices));
		expect(await old).toBeNull();
		expect([get(calling.isSharing), get(brokenShare), words(), liveTracks('video')]).toEqual([true, null, [], 1]);
	});

	/** The app has a new connection, and the server takes the person back into the call. */
	async function comesBack(): Promise<FixtureSocket> {
		const socket = await reconnect();
		const asked = socket.all('call-initiate').at(-1);
		if (!asked) return socket;
		expect(get(brokenShare)).toBe('broken'); // the server has not let them back in
		socket.receive('group-call-started', { ...asked, established: true });
		await settle();
		return socket;
	}
	/** This one goes straight to the other person, and stays up while the server is away. */
	async function straight(): Promise<FixtureSocket> {
		const socket = await inPrivateCall();
		await calling.handleCallOffer(socket as never, 'user-2', 'Ann', { type: 'offer', sdp: '' });
		await settle();
		FixturePeer.all.at(-1)!.becomes('connected');
		return socket;
	}
	for (const [where, begin] of Object.entries({ 'a voice room': inRoom, 'a group call': inGroupCall, 'a private call': straight })) {
		test(`after a broken line the screen is offered again in ${where}, once the call is back`, async () => {
			const first = await begin();
			await press(first);
			expect(get(brokenShare)).toBeNull();
			lose(first);
			await settle();
			expect(get(brokenShare)).toBe('broken'); // nobody could see it yet
			const socket = await comesBack();
			expect(get(brokenShare)).toBe('again');
			// For a server that still holds on to the old connection this person was never gone, so only their app can say it.
			expect([...saidOff(socket), ...socket.all('stop-screen-share')]).toEqual(begin === straight ? [expect.objectContaining({ targetUserId: 'user-2' })] : ['camera', 'screen']);
			await press(socket);
			expect([get(calling.isSharing), get(brokenShare), words()]).toEqual([true, null, []]);
			// Their own Stop is no broken line.
			calling.stopScreenShare(socket as never);
			expect(get(brokenShare)).toBeNull();
		});
	}

	test('the offer is gone with a no, with a sign-out, and with the call', async () => {
		const offered = async () => {
			const socket = await inRoom();
			await press(socket);
			lose(socket);
			const next = await comesBack();
			expect(get(brokenShare)).toBe('again');
			return next;
		};
		await offered();
		forgetBrokenShare();
		expect(get(brokenShare)).toBeNull();
		calling.cleanupAllConnections();

		await offered();
		calling.cleanupAllConnections();
		expect(get(brokenShare)).toBeNull();

		await calling.leaveVoiceChannel(await offered() as never, 'room');
		await inRoom();
		expect(get(brokenShare)).toBeNull();
	});

	test('somebody who leaves in the moment the line breaks is offered nothing when they come back to that room', async () => {
		const first = await inRoom();
		await press(first);
		lose(first);
		await calling.leaveVoiceChannel(first as never, 'room');
		await calling.joinVoiceChannel(await reconnect() as never, 'room');
		expect(get(brokenShare)).toBeNull();
	});

	test('a screen that goes on a good line is no broken one: staff mute this person, or they are out of the call', async () => {
		for (const [begin, end] of [
			[inRoom, async (socket: FixtureSocket) => calling.handleVoiceRestrictions(socket as never, { channelId: 'room', ...muted })],
			[inRoom, (socket: FixtureSocket) => calling.leaveVoiceChannel(socket as never, 'room')],
			[inGroupCall, async () => calling.revokeGroupCall('group')]
		] as const) {
			const socket = await begin(), shown = new Set<unknown>();
			await press(socket);
			const stop = brokenShare.subscribe(now => shown.add(now));
			await end(socket);
			await settle();
			stop();
			clearVoiceAdmissions();
			expect([get(calling.isSharing), [...shown]]).toEqual([false, [null]]);
			calling.cleanupAllConnections();
		}
	});

	test('a screen that was shown in a room is not offered to the private call on top of it', async () => {
		const first = await inRoom();
		await press(first);
		await inPrivateCall(first);
		lose(first);
		const socket = await comesBack();
		expect(get(brokenShare)).toBe('broken');
		calling.endCall(socket as never);
		await settle();
		expect(get(brokenShare)).toBe('again');
	});

	test('nor in the window of another call, where the key would share it into this one', async () => {
		const first = await inRoom();
		await press(first);
		lose(first);
		await calling.joinVoiceChannel(await comesBack() as never, 'another', { listenOnly: true });
		for (const [room, offer] of [['another', 'broken'], ['room', 'again']] as const) {
			calling.toggleChannelCallPanelFor(room);
			expect(get(brokenShare)).toBe(offer);
		}
		calling.toggleChannelCallPanelFor('another');
		calling.dismissChannelCallPanel(); // what is left of the window is about the call they speak in
		expect(get(brokenShare)).toBe('again');
	});

	test('a screen that is taken back in the bar of the browser while the server is asked is not shared', async () => {
		const socket = await inRoom();
		silent(socket);
		let screen!: MediaStream;
		pick(async () => (screen = await own.screen.call(navigator.mediaDevices)));
		const sharing = press(socket);
		await settle();
		screen.getVideoTracks()[0].stop();
		screen.getVideoTracks()[0].onended?.({} as Event);
		expect(await sharing).toBeNull();
		expect([get(calling.isSharing), words()]).toEqual([false, []]);
	});

	test('somebody who closes the picker, stops, or hangs up hears nothing', async () => {
		refuse('NotAllowedError', 'Permission denied by user');
		let socket = await share();
		expect(words()).toEqual([]);

		pick(own.screen);
		silent(socket);
		let sharing = press(socket);
		await settle();
		calling.stopScreenShare(socket as never);
		await sharing;
		expect(words()).toEqual([]);

		sharing = press(socket);
		await settle();
		await calling.leaveVoiceChannel(socket as never, 'room');
		await sharing;
		expect(words()).toEqual([]);

		socket = await share();
		calling.stopScreenShare(socket as never);
		expect([get(calling.isSharing), words()]).toEqual([false, []]);
	});
});
