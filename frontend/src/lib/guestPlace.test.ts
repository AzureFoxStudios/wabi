import { describe, expect, test } from 'bun:test';
import { placeIsKept, readGuestPlace, waitsUntil, whileKeeping } from './guestPlace';

describe("a guest's place", () => {
	test('is what the server says, and nothing for members or an older server', () => {
		expect(readGuestPlace({ waitsHours: 24, joining: 'invite' })).toEqual({ waitsHours: 24, joining: 'invite' });
		expect(readGuestPlace({ waitsHours: 24, joining: 'later' })?.joining).toBe('closed');
		for (const said of [null, undefined, {}, { waitsHours: 0 }, { waitsHours: '24' }, { waitsHours: Infinity }]) expect(readGuestPlace(said)).toBeNull();
	});

	test('waits until a day and a time', () => {
		const place = { waitsHours: 24, joining: 'open' } as const;
		// Saturday 2 January 2027, 14:05 here: a day later is Sunday at the same time.
		expect(waitsUntil(place, new Date(2027, 0, 2, 14, 5).getTime(), 'en-GB')).toMatch(/^Sunday.* 14:05$/);
	});

	test('the end of the old sign-in waits for the answer with the new one, also when keeping fails', async () => {
		let finish!: () => void;
		const order: string[] = [];
		const work = whileKeeping(new Promise<void>((resolve) => { finish = resolve; }).then(() => { order.push('kept'); }));
		const after = placeIsKept().then(() => order.push('looked'));
		finish(); await work; await after;
		expect(order).toEqual(['kept', 'looked']);
		await expect(whileKeeping(Promise.reject(new Error('no')))).rejects.toThrow('no');
		await placeIsKept();
	});
});
