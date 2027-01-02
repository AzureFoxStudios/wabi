import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { createRetentionPick } from './retentionPick';

const later = () => {
	let done!: () => void;
	const promise = new Promise<void>((resolve) => { done = resolve; });
	return { promise, done };
};

test('a new lifetime is on its way until the server has answered, and says so when that takes a while', async () => {
	const answer = later();
	const asked: unknown[] = [];
	const picked = createRetentionPick((...what) => { asked.push(what); return answer.promise; }, 5);
	expect(get(picked)).toBeNull();
	const saving = picked.pick('dm-1', '1h');
	expect(asked).toEqual([['dm-1', '1h']]);
	expect(get(picked)).toEqual({ id: 'dm-1', value: '1h', slow: false });
	await Bun.sleep(20);
	expect(get(picked)).toEqual({ id: 'dm-1', value: '1h', slow: true });
	answer.done();
	await saving;
	expect(get(picked)).toBeNull();
});

test('a quick answer never says "Saving…", and the last pick is the one that counts', async () => {
	const answers = [later(), later()];
	let next = 0;
	const picked = createRetentionPick(() => answers[next++].promise, 5);
	const seen: unknown[] = [];
	picked.subscribe((pick) => seen.push(pick && [pick.value, pick.slow]));
	const first = picked.pick('dm-1', '1h');
	const second = picked.pick('dm-1', '7d');
	// The first answer comes while the second pick is on its way: that one stays.
	answers[0].done();
	await first;
	expect(get(picked)?.value).toBe('7d');
	answers[1].done();
	await second;
	await Bun.sleep(20);
	expect(seen).toEqual([null, ['1h', false], ['7d', false], null]);
});

test('a save that breaks ends the pick too', async () => {
	const picked = createRetentionPick(async () => { throw new Error('broken'); }, 5);
	await expect(picked.pick('dm-1', '1h')).rejects.toThrow('broken');
	expect(get(picked)).toBeNull();
});
