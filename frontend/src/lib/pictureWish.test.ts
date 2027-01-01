import { expect, jest, test } from 'bun:test';
import { PictureWish } from './pictureWish';

/** A server that answers when the test says so. `asked`: what is under way or was. */
function server() {
	const asked: { leaveOut: string[]; answer: (error: unknown, answer?: unknown) => void }[] = [];
	const socket = { timeout: (ms: number) => ({ emit: (event: string, { sessionId, leaveOut }: any, answer: any) => {
		expect([ms > 0, event, sessionId]).toEqual([true, 'wabidb-pictures', 'channel:room']);
		asked.push({ leaveOut, answer });
	} }) };
	return { socket, asked, does: () => { const one = asked.at(-1)!; one.answer(null, { ok: true, leaveOut: one.leaveOut }); }, silent: () => asked.at(-1)!.answer(new Error('operation has timed out')) };
}

test('one question at a time, and the last wish is the one that counts', () => {
	const { socket, asked, does } = server(), back: string[] = [], wish = new PictureWish(socket, 'channel:room', () => back.push('less'));
	wish.want([]);
	wish.want(['screen', 'camera']);
	wish.want(['camera']);
	expect([asked.map((one) => one.leaveOut), wish.can]).toEqual([[[]], null]);
	does();
	expect([asked.map((one) => one.leaveOut), wish.can]).toEqual([[[], ['camera']], true]);
	does();
	wish.want(['camera']);
	expect([asked.length, back]).toEqual([2, []]);
	wish.want([]);
	expect(back).toEqual([]); // nothing comes through before the server says so
	does();
	expect([asked.length, back]).toEqual([3, ['less']]);
});

test('a server that answers everything but this is an older one: after three questions it hears only now and then what is wanted', () => {
	jest.useFakeTimers();
	try {
		const { socket, asked, does, silent } = server(), wish = new PictureWish(socket, 'channel:room');
		wish.want(['camera']);
		silent(); silent();
		expect([asked.length, wish.can]).toEqual([3, null]);
		silent();
		wish.want(['camera']);
		expect([asked.length, wish.can]).toEqual([3, false]);
		wish.want([]); // if it does know after all, nothing may stay left out
		expect(asked.map((one) => one.leaveOut)).toEqual([['camera'], ['camera'], ['camera'], []]);
		silent();
		jest.advanceTimersByTime(59_000);
		expect(asked.length).toBe(4);
		jest.advanceTimersByTime(1_000);
		does();
		expect([asked.length, wish.can]).toEqual([5, true]);
	} finally { jest.useRealTimers(); }
});

test('an answer that waits behind the pictures is not missing: only one that was overtaken by a later one is', () => {
	let read = false;
	const { socket, asked, does, silent } = server(), wish = new PictureWish(socket, 'channel:room', undefined, () => read);
	wish.want(['camera']);
	for (let i = 0; i < 8; i++) silent();
	expect([asked.length, wish.can]).toEqual([9, null]);
	read = true;
	silent(); silent();
	expect(wish.can).toBe(null);
	does();
	expect(wish.can).toBe(true);
});

test('an answer that got lost on a full line is no answer: it asks again for as long as it takes', () => {
	const { socket, asked, does, silent } = server(), wish = new PictureWish(socket, 'channel:room');
	wish.want([]);
	does();
	wish.want(['camera', 'screen']);
	for (let i = 0; i < 5; i++) silent();
	expect([asked.length, asked.at(-1)!.leaveOut, wish.can]).toEqual([7, ['camera', 'screen'], true]);
	does();
	expect(asked.length).toBe(7);
});

test('pictures that come again are noticed also when the first answer about it got lost', () => {
	const { socket, does, silent } = server(), back: string[] = [], wish = new PictureWish(socket, 'channel:room', () => back.push('less'));
	wish.want(['camera']);
	does();
	wish.want([]);
	silent();
	does();
	expect(back).toEqual(['less']);
});

test('a sound that the server cannot begin again just now is asked for once more', () => {
	jest.useFakeTimers();
	try {
		const { socket, asked, does } = server(), back: string[] = [], wish = new PictureWish(socket, 'channel:room', () => back.push('less'));
		wish.want(['camera', 'screen-sound']);
		does();
		wish.want([]);
		asked[1].answer(null, { ok: true, leaveOut: ['screen-sound'] });
		expect([asked.length, back]).toEqual([2, ['less']]);
		jest.advanceTimersByTime(3_000);
		does();
		expect([asked.length, asked[2].leaveOut, back]).toEqual([3, [], ['less', 'less']]);
	} finally { jest.useRealTimers(); }
});

test('a no is asked again a little later, and nothing is asked after the call', () => {
	jest.useFakeTimers();
	try {
		const { socket, asked } = server(), wish = new PictureWish(socket, 'channel:room');
		wish.want(['camera']);
		asked[0].answer(null, { ok: false, error: 'not in this call' });
		wish.want(['camera']);
		expect(asked.length).toBe(1);
		jest.advanceTimersByTime(3_000);
		expect(asked.length).toBe(2);
		asked[1].answer(null, { ok: false, error: 'not in this call' });
		wish.close();
		jest.advanceTimersByTime(10_000);
		expect(asked.length).toBe(2);
	} finally { jest.useRealTimers(); }
});
