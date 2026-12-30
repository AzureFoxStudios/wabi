import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { changeConversation, conversationsChanging } from './dmE2eeBusy';

const waiting = () => { let end!: () => void; const done = new Promise<void>((resolve) => { end = resolve; }); return { done, end }; };

test('one change at a time for a conversation, whichever view asks', async () => {
	const asked: string[] = [];
	const slow = waiting();
	const middle = changeConversation('dm-1', async (id) => { asked.push(`middle ${id}`); await slow.done; });
	expect(await changeConversation('dm-1', async (id) => { asked.push(`panel ${id}`); })).toBe(false);
	expect(asked).toEqual(['middle dm-1']);
	expect(get(conversationsChanging)).toEqual(['dm-1']);
	slow.end();
	expect(await middle).toBe(true);
	expect(get(conversationsChanging)).toEqual([]);
	await changeConversation('dm-1', async (id) => { asked.push(`panel ${id}`); });
	expect(asked).toEqual(['middle dm-1', 'panel dm-1']);
});

test('a slow one does not hold the others, and a failed one lets go', async () => {
	const slow = waiting();
	const first = changeConversation('dm-1', () => slow.done);
	await expect(changeConversation('dm-2', async () => { throw new Error('refused'); })).rejects.toThrow('refused');
	expect(get(conversationsChanging)).toEqual(['dm-1']);
	slow.end();
	await first;
	expect(get(conversationsChanging)).toEqual([]);
});

test('without a conversation nothing is asked', async () => {
	let asked = false;
	await changeConversation(null, async () => { asked = true; });
	expect(asked).toBe(false);
});
