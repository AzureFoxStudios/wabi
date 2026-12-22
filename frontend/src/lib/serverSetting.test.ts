import { describe, expect, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import { createServerSetting } from './serverSetting';

/** Answers the test hands out one by one. */
function answers<T>() {
	const waiting: Array<{ resolve: (value: T | null) => void; reject: (error: Error) => void }> = [];
	return {
		ask: () => new Promise<T | null>((resolve, reject) => waiting.push({ resolve, reject })),
		async give(value: T | null) { waiting.shift()!.resolve(value); await Bun.sleep(0); },
		async fail() { waiting.shift()!.reject(new Error('network')); await Bun.sleep(0); },
		get open() { return waiting.length; }
	};
}

function setup(first = 'server|1') {
	const scope = writable(first);
	const loads = answers<string>();
	const saves = answers<string>();
	const setting = createServerSetting<string>({ scope, load: loads.ask, save: saves.ask });
	const stop = setting.subscribe(() => {});
	return { scope, loads, saves, setting, stop, now: () => get(setting) };
}

describe('a setting the server keeps', () => {
	test('shows nothing until the server answered, then exactly its answer', async () => {
		const s = setup();
		expect(s.now()).toEqual({ value: null, state: 'loading', saveFailed: false });
		await s.loads.give('nobody');
		expect(s.now()).toEqual({ value: 'nobody', state: 'ready', saveFailed: false });
		s.stop();
	});

	test('an unknown answer and a failed request are both unavailable, never a value', async () => {
		for (const bad of ['unknown', 'network'] as const) {
			const s = setup();
			await (bad === 'unknown' ? s.loads.give(null) : s.loads.fail());
			expect(s.now()).toEqual({ value: null, state: 'unavailable', saveFailed: false });
			expect(await s.setting.save('anybody')).toBe(false);
			expect(s.saves.open).toBe(0);
			s.stop();
		}
	});

	test('a change that is not confirmed is taken back', async () => {
		const s = setup();
		await s.loads.give('friends');
		for (const end of [() => s.saves.fail(), () => s.saves.give(null)]) {
			const saved = s.setting.save('anybody');
			expect(s.now().state).toBe('saving');
			await end();
			expect(await saved).toBe(false);
			expect(s.now()).toEqual({ value: 'friends', state: 'ready', saveFailed: true });
		}
		const saved = s.setting.save('nobody');
		await s.saves.give('nobody');
		expect(await saved).toBe(true);
		expect(s.now()).toEqual({ value: 'nobody', state: 'ready', saveFailed: false });
		s.stop();
	});

	test('another account drops the value and every late answer', async () => {
		const s = setup();
		s.scope.set('server|2');
		await s.loads.give('anybody');
		expect(s.now()).toEqual({ value: null, state: 'loading', saveFailed: false });
		await s.loads.give('nobody');
		expect(s.now().value).toBe('nobody');
		void s.setting.save('friends');
		s.scope.set('');
		await s.saves.give('friends');
		expect(s.now()).toEqual({ value: null, state: 'idle', saveFailed: false });
		s.stop();
	});

	test('what the server says live wins over an answer still on its way', async () => {
		const s = setup();
		s.setting.heard('nobody');
		await s.loads.give('anybody');
		expect(s.now().value).toBe('nobody');
		s.stop();
	});
});
