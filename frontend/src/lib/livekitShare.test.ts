import { expect, test } from 'bun:test';
import { livekitShareOf } from './livekitShare';

test('how far a screen in a LiveKit room is, read anew from a stream that stays the same', () => {
	expect([null, undefined, {} as MediaStream].map(livekitShareOf)).toEqual([null, null, null]);
	const stream = { __wabiLivekitShare: true, __wabiLivekitShareOwnerId: 'user-2', __wabiLivekitSharePending: true, __wabiLivekitShareViewing: false };
	const now = () => livekitShareOf(stream as unknown as MediaStream);
	expect(now()).toEqual({ owner: 'user-2', state: 'offered' });
	stream.__wabiLivekitShareViewing = true;
	expect(now()?.state).toBe('coming');
	stream.__wabiLivekitSharePending = false;
	expect(now()?.state).toBe('open');
});
