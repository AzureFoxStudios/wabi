import { expect, mock, test } from 'bun:test';

let answers: Array<() => Response> = [];
let asked = 0;
mock.module('../api/channelAccess', () => ({ fetchChannel: async () => { asked++; return answers.shift()!(); } }));
const { readProjectPeople } = await import('./projectPeople');
const people = [{ id: 9, name: 'Theo', isBot: false }];
const here = () => Response.json({ members: people }), broken = () => { throw new TypeError('no line'); }, busy = () => new Response('', { status: 503 });
const read = (given: Array<() => Response>, wanted = () => true) => { answers = given; asked = 0; return readProjectPeople('https://one.test', 'plan', wanted, [0, 0]); };

test('the names of a project are asked for again when a request is lost', async () => {
	expect(await read([broken, busy, here])).toEqual(people);
	expect(asked).toBe(3);
	await expect(read([broken, broken, broken])).rejects.toThrow('no line');
});

test('nobody asks again without access, or when the project was left', async () => {
	expect(await read([() => new Response('', { status: 403 }), here])).toBeNull();
	expect(asked).toBe(1);
	expect(await read([() => { throw new Error('You were banned from this channel'); }, here])).toBeNull();
	expect(asked).toBe(1);
	expect(await read([broken, here], () => asked === 0)).toBeNull();
	expect(asked).toBe(1);
});
