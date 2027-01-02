/** Who is big in a call whose line is lost (callTilePicks.ts), with the app's real call code. */
import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { connect, lose, pass, settle, signIn, type FixtureSocket } from '../../test/callCoreFixture';

const calling = await import('./calling_impl_core');
const { callSessionManager } = await import('./callSessionManager');
const { callSocketInitialized } = await import('./callSocketLifecycle');
const { callTilePicks } = await import('./callTilePicks');
const { applyPick, emptyMemory } = await import('./callTileOrder');
const { groupMembership } = await import('./groupAccess');

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

/** With a group that can be called. */
function online(): FixtureSocket {
	const socket = connect();
	groupMembership.beginConnection();
	const realm = groupMembership.realm()!;
	groupMembership.apply({ id: 'group', name: 'Group', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' } as never, realm);
	groupMembership.finishInit(realm);
	return socket;
}
const hangUp = async () => calling.endCall(null);
const calls = {
	'a voice room': {
		id: 'room', relay: 'channel:room', leave: () => calling.leaveVoiceChannel(null, 'room'),
		begin: async (socket: FixtureSocket) => { await calling.joinVoiceChannel(socket as never, 'room'); }
	},
	'a direct call': {
		id: 'direct:user-2', relay: 'dm:user-1:user-2', leave: hangUp,
		begin: async (socket: FixtureSocket) => {
			calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: false, routes: ['wabidb'] });
			await calling.answerCall(socket as never, 'user-2', false);
		}
	},
	'a group call': {
		id: 'group', relay: 'channel:group', leave: hangUp,
		begin: async (socket: FixtureSocket) => {
			const starting = calling.startGroupCall(socket as never, 'group', 'Group', false);
			await settle();
			socket.receive('group-call-started', { ...socket.all('call-initiate').at(-1), established: true });
			await starting;
		}
	}
};

for (const [what, { id, relay, leave, begin }] of Object.entries(calls)) {
	const picked = () => callTilePicks.of(id).picked, running = () => callSessionManager.list().map((one) => [one.id, one.lifecycle]);
	const lost = async () => {
		const socket = online();
		await begin(socket);
		callTilePicks.change(id, () => applyPick(emptyMemory(), 'user-2'));
		lose(socket);
		expect([running(), picked()]).toEqual([[[id, 'reconnecting']], ['user-2']]);
	};

	test(`${what}: whoever leaves while the line is lost begins the next one with nobody picked`, async () => {
		await lost();
		await leave();
		expect([running(), picked()]).toEqual([[], []]);
	});

	test(`${what}: the app gives it up, and whoever comes back soon finds it as it was, but nobody else does`, async () => {
		await lost();
		const socket = online();
		socket.refuses = relay; // and a group is not let in again at all here
		void callSocketInitialized(socket as never);
		await pass(70);
		expect([running(), picked()]).toEqual([[], ['user-2']]);
		signIn(2);
		expect(picked()).toEqual([]);
		signIn();
		await begin(online());
		expect(picked()).toEqual(['user-2']);
		await leave();
		expect([running(), picked()]).toEqual([[], []]);
	});
}
