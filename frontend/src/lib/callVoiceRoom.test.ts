import { afterEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, connect, settle, type FixtureSocket } from '../../test/callCoreFixture';

const calling = await import('./calling_impl_core');

afterEach(() => { calling.cleanupAllConnections(); FixturePeer.all.length = 0; });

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
