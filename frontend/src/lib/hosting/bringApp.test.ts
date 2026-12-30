import { expect, test } from 'bun:test';
import { bringApp } from './bringApp';

/** `lost` files in a row, and who answers after each of them. */
async function bring(lost: number, answers: (asked: number) => boolean) {
	let tries = 0, asked = 0;
	const pauses: number[] = [], told: number[] = [];
	Object.defineProperty(globalThis, 'window', { configurable: true, value: { __wabiFetchApp: async (tell: (here: number, all: number) => void) => {
		tell(1, 2);
		if (tries++ < lost) throw new TypeError('Failed to fetch');
	} } });
	await bringApp((share) => told.push(share), async () => answers(asked++), async (ms) => void pauses.push(ms));
	return { tries, asked, pauses, last: told.at(-1) };
}

test('a file that got lost is asked for again, and nobody is asked whether they are there', async () => {
	expect(await bring(2, () => true)).toEqual({ tries: 3, asked: 0, pauses: [1000, 3000], last: 1 });
});

test('a file that never comes holds nobody up for good, when the server is there', async () => {
	expect((await bring(Infinity, () => true)).tries).toBe(4);
});

test('without a signal it stays and goes on trying, for as long as that takes', async () => {
	const { tries, asked, pauses } = await bring(Infinity, (asked) => asked === 20);
	expect([tries, asked]).toEqual([24, 21]);
	expect(Math.max(...pauses)).toBe(15_000);
});
