import { expect, test } from 'bun:test';
import { aiListChanged, listReader, onAiListNews } from './aiListNews';

/** A reader whose answers come when the test says so. */
function slow() {
	const begun: boolean[] = [], ends: (() => void)[] = [];
	const reader = listReader((quiet) => { begun.push(quiet); return new Promise((end) => ends.push(end)); });
	const answer = async () => { ends.shift()!(); for (let turn = 0; turn < 5; turn++) await Promise.resolve(); };
	return { begun, answer, reader };
}

test('news reaches every open list, and none that was closed', () => {
	const heard: string[] = [];
	const table = onAiListNews(() => heard.push('table')), requests = onAiListNews(() => heard.push('requests'));
	expect(heard).toEqual([]);
	aiListChanged();
	table();
	aiListChanged();
	requests();
	aiListChanged();
	expect(heard).toEqual(['table', 'requests', 'requests']);
});

test('news waits for the answer somebody asked for, also when they ask once more', async () => {
	const { begun, answer, reader } = slow();
	void reader.now();
	void reader.hear();
	void reader.now();
	expect(begun).toEqual([false, false]);
	await answer();
	expect(begun).toEqual([false, false]);
	await answer();
	expect(begun).toEqual([false, false, true]);
});

test('much news during one reading is one more reading, and none is lost', async () => {
	const { begun, answer, reader } = slow();
	void reader.hear();
	await Promise.resolve(); await Promise.resolve();
	expect(begun).toEqual([true]);
	for (let more = 0; more < 5; more++) void reader.hear();
	await answer();
	expect(begun).toEqual([true, true]);
	await answer();
	expect(begun).toEqual([true, true]);
	void reader.hear();
	await Promise.resolve(); await Promise.resolve();
	expect(begun).toEqual([true, true, true]);
});
