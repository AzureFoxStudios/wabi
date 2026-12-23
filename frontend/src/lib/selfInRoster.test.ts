import { expect, test } from 'bun:test';
import { selfInRoster } from './selfInRoster';
import type { User } from './socket-types';

const person = (username: string, dbUserId?: number, highestRole = 'member') => ({ id: `s-${username}`, username, dbUserId, highestRole }) as User;

test('an owner who changed their name is still the owner after a reload', () => {
	const people = [person('mara', 9), person('Mara Olsen', 4, 'owner')];
	expect(selfInRoster(people, 4, 'mara')?.highestRole).toBe('owner');
	expect(selfInRoster([person('mara', 9)], 4, 'mara')).toBeNull();
	expect(selfInRoster([person('visitor')], null, ' Visitor ')?.id).toBe('s-visitor');
	expect(selfInRoster(people, null, 'Mara Olsen')?.dbUserId).toBe(4);
});
