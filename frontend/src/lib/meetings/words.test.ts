import { expect, test } from 'bun:test';
import { roomToHopInto } from './hopIn';
import { goneWords, keepChoices } from './keepWords';
import { DAY, MINUTE } from './meeting';
import { takeAlongText } from './takeAlong';

test('it says the day it goes, hours on the last day, and nothing while it stays', () => {
	const now = new Date(2027, 0, 1, 12, 0).getTime();
	const say = (at: number) => goneWords(at, now, 'en', (key, options) => `${key} ${Object.values(options?.values ?? {}).join()}`);
	expect(say(Infinity)).toBe('');
	expect(say(now + 4 * DAY)).toBe('meet.gone_on Tuesday, January 5');
	expect(say(now + 5 * 60 * MINUTE)).toBe('meet.gone_in in 5 hours');
	expect(say(now + 1000)).toBe('meet.gone_in in 1 minute');
});

test('what would be gone at once is not on offer, and what is set now always is', () => {
	const offered = (now: string, over: number) => keepChoices(now, (key) => key, over).map((one) => one.value);
	expect(offered('7d', -5 * DAY)).toEqual(['24h', '3d', '7d', '14d', '30d', '90d', 'forever']);
	expect(offered('7d', 3 * DAY)).toEqual(['7d', '14d', '30d', '90d', 'forever']);
	expect(offered('5d', 4 * DAY)).toEqual(['5d', '7d', '14d', '30d', '90d', 'forever']);
});

test('the file holds what the meeting was, and leaves out what it was not', () => {
	expect(takeAlongText({ title: 'Plan\nthe stall', when: 'Sunday 20:00', place: '#market, Lounge', note: 'Theo drives.\n- rope', people: [{ label: 'Said yes', names: 'Mina and Theo' }] }))
		.toBe('# Plan the stall\n\nSunday 20:00  \n#market, Lounge\n\nTheo drives.\n- rope\n\n- Said yes: Mina and Theo\n');
	expect(takeAlongText({ title: 'A', when: 'b', place: '', note: ' ', people: [] })).toBe('# A\n\nb\n');
});

test('hopping in goes where people are, else to the room of the same name, else to the first', () => {
	const rooms = [
		{ id: 't', name: 'market', type: 'text' }, { id: 'b', name: 'Lounge', type: 'voice', position: 2 }, { id: 'a', name: 'Hall', type: 'voice', position: 1 },
		{ id: 'm', name: 'market', type: 'voice', position: 3 }, { id: 'x', name: 'Side', type: 'voice', position: 0, isBreakout: true }
	];
	const go = (from: string, people: Record<string, unknown[]> = {}, among = rooms) => roomToHopInto(from, among, people)?.id ?? null;
	expect(go('t')).toBe('m');
	expect(go('t', { b: [1], x: [1, 2] })).toBe('b');
	expect(go('other')).toBe('a');
	expect(go('t', {}, rooms.slice(0, 1))).toBeNull();
});
