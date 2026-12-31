import { expect, test } from 'bun:test';
import { askTogether } from './askTogether';

test('who asks at the same moment shares one request, who asks later gets a new one', async () => {
	let asked = 0;
	const inventory = askTogether(async () => ++asked);
	expect(await Promise.all([inventory('here'), inventory('here'), inventory('here')])).toEqual([1, 1, 1]);
	expect(await inventory('here')).toBe(2);
});

test('another server is another question', async () => {
	let asked = 0;
	const inventory = askTogether(async () => ++asked);
	expect(await Promise.all([inventory('one'), inventory('two')])).toEqual([1, 2]);
});

test('a refused request is refused for everybody who waited, and can be asked again', async () => {
	let asked = 0;
	const inventory = askTogether(async () => { if (++asked === 1) throw new Error('no line'); return asked; });
	const both = await Promise.allSettled([inventory('here'), inventory('here')]);
	expect(both.map((answer) => answer.status)).toEqual(['rejected', 'rejected']);
	expect(await inventory('here')).toBe(2);
});
