import { beforeEach, expect, mock, test } from 'bun:test';

const profiles: Record<number, object | Error> = {};
let list: Array<{ userId: number; username: string }> = [];
const asked: string[] = [];
mock.module('./community', () => ({
	call: async (_server: string, path: string) => {
		asked.push(path);
		if (path === 'users') return list;
		const profile = profiles[Number(path.split('/').pop())] ?? {};
		if (profile instanceof Error) throw profile;
		return profile;
	}
}));
const { arrivals } = await import('./people');
const server = 'http://127.0.0.1:3001';
beforeEach(() => { asked.length = 0; list = [{ userId: 1, username: 'Alex' }]; for (const id in profiles) delete profiles[id]; });

test('says who is new, once, in the order they came', async () => {
	const known = new Set([1]);
	expect(await arrivals(server, known)).toEqual([]);
	expect(asked).toEqual(['users']); // nobody new: one small question
	list = [{ userId: 9, username: 'Noah' }, { userId: 1, username: 'Alex' }, { userId: 4, username: 'Mia' }];
	expect(await arrivals(server, known)).toEqual(['Mia', 'Noah']);
	expect(await arrivals(server, known)).toEqual([]);
});

test('an AI the owner connects meanwhile is no friend who came', async () => {
	const known = new Set([1]);
	list.push({ userId: 2, username: 'claude' });
	profiles[2] = { isBot: true };
	expect(await arrivals(server, known)).toEqual([]);
	expect(known.has(2)).toBe(true);
});

test('an answer that gets lost is asked for again, and nobody is forgotten', async () => {
	const known = new Set([1]);
	list.push({ userId: 2, username: 'Mia' });
	profiles[2] = new Error('lost');
	await expect(arrivals(server, known)).rejects.toThrow('lost');
	delete profiles[2];
	expect(await arrivals(server, known)).toEqual(['Mia']);
});
