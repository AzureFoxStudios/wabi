import { expect, test } from 'bun:test';
import { isOwnMessage } from '$lib/userLookupStore';

const me = { id: 'sock-1', username: 'ronin', dbUserId: 42 };

// Up arrow on an empty composer edits your last message. It broke after switching channels because the
// messages loaded then carry "user-<dbId>" as their author, not the socket id the composer compared.
test('your message is recognised by socket id, user-<dbId> or the bare account id, whatever its name', () => {
	expect(isOwnMessage({ user: 'someone', userId: 'sock-1' }, me)).toBe(true);
	expect(isOwnMessage({ user: 'someone', userId: 'user-42' }, me)).toBe(true);
	expect(isOwnMessage({ user: 'old-name', userId: '42' }, me)).toBe(true);
});

// A reused or renamed name is not authorship: the server refuses the edit, so up arrow must not pick it.
test('a namesake\'s message is not yours', () => {
	expect(isOwnMessage({ user: 'ronin', userId: 'user-41' }, me)).toBe(false);
	expect(isOwnMessage({ user: 'ronin', userId: 'other' }, me)).toBe(false);
	expect(isOwnMessage({ user: 'ronin', userId: '41' }, me)).toBe(false);
});

test('another person\'s message is not yours, and nobody is signed in means nothing is', () => {
	expect(isOwnMessage({ user: 'sam', userId: 'user-43' }, me)).toBe(false);
	expect(isOwnMessage({ user: 'sam', userId: 'sock-2' }, me)).toBe(false);
	expect(isOwnMessage({ user: 'ronin', userId: 'sock-1' }, null)).toBe(false);
});
