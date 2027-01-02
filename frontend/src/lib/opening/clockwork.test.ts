import { expect, test } from 'bun:test';
import { clockwork, type Step } from './crew';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('runs once and then rests', async () => {
	const said: string[] = [];
	const steps: Step[] = [[1, () => said.push('a')], [1, () => said.push('b')]];
	const evening = clockwork(steps, false);
	evening.go();
	await pause(40);
	evening.go();
	await pause(20);
	expect(said).toEqual(['a', 'b']);
});

test('goes on where it was stopped, and never runs twice at once', async () => {
	const said: string[] = [];
	const evening = clockwork([[1, () => said.push('a')], [30, () => said.push('b')]], false);
	evening.go();
	evening.go();
	await pause(15);
	evening.stop();
	await pause(40);
	expect(said).toEqual(['a']);
	evening.go();
	await pause(60);
	expect(said).toEqual(['a', 'b']);
});

test('goes round until it is stopped', async () => {
	let turns = 0;
	const voices = clockwork([[1, () => (turns += 1)]]);
	voices.go();
	await pause(40);
	voices.stop();
	const then = turns;
	expect(then).toBeGreaterThan(2);
	await pause(20);
	expect(turns).toBe(then);
});
