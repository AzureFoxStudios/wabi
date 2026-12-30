import { describe, expect, test } from 'bun:test';
import { get, readable } from 'svelte/store';
import type { User } from '$lib/socket-types';
import { createUserLookupStore } from '$lib/userLookupStore';
import { reactionPresentation } from './reactionPresentation';

const me = { id: 'self-socket', dbUserId: 42, username: 'Me' };
const known = get(createUserLookupStore(readable([{ id: 'other-socket', dbUserId: 7, username: 'Other' }] as User[])));

describe('reaction attribution', () => {
	test('unknown IDs remain unknown and never borrow the current username', () => {
		expect(reactionPresentation(['user-999', 'missing-socket'], known, me, 'Unknown user'))
			.toEqual({ userReacted: false, tooltip: 'Unknown user, Unknown user' });
	});

	test('numeric live IDs and stable history IDs agree on selection and attribution', () => {
		for (const id of ['42', 'user-42', 'self-socket']) {
			expect(reactionPresentation([id], known, me, 'Unknown user'))
				.toEqual({ userReacted: true, tooltip: 'Me' });
		}
	});

	test('other users resolve by stable, numeric or socket ID without selecting my reaction', () => {
		for (const id of ['7', 'user-7', 'other-socket']) {
			expect(reactionPresentation([id], known, me, 'Unknown user'))
				.toEqual({ userReacted: false, tooltip: 'Other' });
		}
	});

	test('malformed identity suffixes do not resolve to a registered user', () => {
		expect(reactionPresentation(['user-7bad'], known, undefined, 'Unknown user'))
			.toEqual({ userReacted: false, tooltip: 'Unknown user' });
	});

	test('no signed-in person yet: null just after sign-in reads like undefined', () => {
		for (const nobody of [null, undefined]) {
			expect(reactionPresentation(['user-7', 'user-42'], known, nobody, 'Unknown user'))
				.toEqual({ userReacted: false, tooltip: 'Other, Unknown user' });
		}
	});
});
