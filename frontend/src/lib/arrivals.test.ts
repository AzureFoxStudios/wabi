import { expect, test } from 'bun:test';
import { watchArrivals } from './arrivals';

test('what was there when a list opened is not news; what comes after is', () => {
	const watch = watchArrivals();
	expect([...watch('room', null)]).toEqual([]);
	expect([...watch('room', ['a', 'b'])]).toEqual([]);
	expect([...watch('room', ['c', 'a', 'b'])]).toEqual(['c']);
	expect([...watch('room', ['c', 'a', 'b'])]).toEqual(['c']);
});

test('one that was seen does not come back, and a load in between forgets nothing', () => {
	const watch = watchArrivals();
	watch('room', ['a']);
	watch('room', ['a', 'b', 'c']).delete('b');
	watch('room', null);
	expect([...watch('room', ['a', 'b', 'c', 'd'])]).toEqual(['c', 'd']);
});

test('another room or thread starts anew', () => {
	const watch = watchArrivals();
	watch('one', ['a']);
	watch('one', ['a', 'b']);
	expect([...watch('two', ['x', 'y'])]).toEqual([]);
	expect([...watch('one', ['a', 'b', 'c'])]).toEqual([]);
	expect([...watch('one', ['a', 'b', 'c', 'd'])]).toEqual(['d']);
});

test('the first answer in a thread without any is news', () => {
	const watch = watchArrivals();
	watch('thread', []);
	expect([...watch('thread', ['first'])]).toEqual(['first']);
});
