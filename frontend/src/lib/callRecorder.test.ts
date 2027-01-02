import { describe, expect, test } from 'bun:test';
import { createCallRecorder, NotInCall, RecordingCancelled, SIGN_LASTS_MS, type RecordedCall } from './callRecorder';

/** A server that shows a sign, a recorder that runs, and a line in between that can be cut. */
function world() {
	const w = {
		now: 0,
		connected: true,
		call: { key: 'direct:bob', scope: 'direct', rooms: [] } as RecordedCall | null,
		/** What the others see: the recordings announced now. */
		signs: new Set<string>(),
		running: null as string | null,
		answers: true,
		asked: 0,
		/** The server has taken this person out of the call. */
		out: false,
		opened: [] as string[],
		/** The rooms that may be recorded. */
		told: [] as string[],
		/** The rooms the server has this person in; null: it doesn't say. */
		admitted: null as string[] | null,
		phases: [] as string[],
		ended: [] as string[],
		held: null as null | (() => void),
		holding: false
	};
	let made = 0;
	const check = () => { if (w.running && w.signs.size === 0) throw new Error('RECORDS WITHOUT A SIGN'); };
	const recorder = createCallRecorder<{ file: string }, string>({
		call: () => w.call,
		connected: () => w.connected,
		now: () => w.now,
		newId: () => `r${++made}`,
		async sign(on, id) {
			if (w.holding) await new Promise<void>((resolve) => { w.held = resolve; });
			if (!w.connected || !w.answers) throw new Error('no answer');
			if (on) w.asked++;
			if (on && w.out) throw new NotInCall('not in this call');
			if (on) w.signs.add(id); else w.signs.delete(id);
			check();
			if (on && w.admitted) return w.admitted;
		},
		async open({ file }, call) {
			w.opened.push(file);
			w.told = call.rooms;
			w.running = file; check();
			return {
				told: (now) => { w.told = now.rooms; },
				pause: () => { w.running = null; }, resume: () => { w.running = file; check(); },
				halt: () => { w.running = null; }, discard: () => { w.running = null; },
				finish: async () => file
			};
		}
	}, { phase: (phase) => w.phases.push(phase), ended: (why, saved) => { w.ended.push(why); void saved; } });
	const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
	/** Time goes by, looked at once a second as the app does. */
	const wait = async (ms: number) => { for (const end = w.now + ms; w.now < end;) { w.now += 1000; recorder.look(); await settle(); } };
	const release = async () => { const go = w.held; w.held = null; w.holding = false; go?.(); await settle(); };
	return { w, recorder, settle, wait, release };
}

describe('nothing is recorded without the sign', () => {
	test('a start waits for the sign, and without an answer nothing is recorded', async () => {
		const { w, recorder } = world();
		w.answers = false;
		await expect(recorder.start({ file: 'a' })).rejects.toThrow('no answer');
		expect(w.opened).toEqual([]);
		expect(w.phases).toEqual(['starting', 'idle']);
		expect(recorder.busy()).toBe(false);
	});

	test('another call took the place of this one while the server was asked: nothing is recorded', async () => {
		const { w, recorder, settle, release } = world();
		w.holding = true;
		const start = recorder.start({ file: 'a' }).catch((error) => error);
		await settle();
		w.call = { key: 'direct:eve', scope: 'direct', rooms: [] };
		await release();
		expect(await start).toBeInstanceOf(RecordingCancelled);
		await settle();
		expect([w.opened, w.running, [...w.signs], recorder.busy()]).toEqual([[], null, [], false]);
	});

	test('a room joined later is taken in only after its people have been told', async () => {
		const { w, recorder, settle, wait, release } = world();
		w.call = { key: 'voice', scope: 'channel', rooms: ['a'] };
		await recorder.start({ file: 'a' });
		w.holding = true;
		w.call = { key: 'voice', scope: 'channel', rooms: ['a', 'b'] };
		await wait(3000);
		expect([w.running, w.told]).toEqual([null, ['a']]);
		await release(); await settle();
		expect([w.running, w.told]).toEqual(['a', ['a', 'b']]);
	});

	test('the server has not let them into the second room yet: it records the first, and the second once it is in', async () => {
		const { w, recorder, wait } = world();
		w.call = { key: 'voice', scope: 'channel', rooms: ['a', 'b'] };
		w.admitted = ['a'];
		await recorder.start({ file: 'a' });
		await wait(40_000);
		expect([w.running, w.told, w.ended]).toEqual(['a', ['a'], []]);
		const asked = w.asked;
		await wait(120_000);
		expect(w.asked - asked).toBeLessThanOrEqual(5);
		w.admitted = ['a', 'b'];
		await wait(30_000);
		expect([w.running, w.told]).toEqual(['a', ['a', 'b']]);
	});

	test('Stop during the start: nothing is recorded and no sign stays behind', async () => {
		const { w, recorder, settle, release } = world();
		w.holding = true;
		const start = recorder.start({ file: 'a' }).catch((error) => error);
		await settle();
		expect(await recorder.stop()).toBeNull();
		await release();
		expect(await start).toBeInstanceOf(RecordingCancelled);
		await settle();
		expect([w.opened, w.running, [...w.signs]]).toEqual([[], null, []]);
	});

	test('Stop during the start and Start again at once: the second one keeps its sign', async () => {
		const { w, recorder, settle, release } = world();
		w.holding = true;
		const first = recorder.start({ file: 'a' }).catch((error) => error);
		await settle();
		await recorder.stop();
		const second = recorder.start({ file: 'b' });
		await release();
		await first; await second; await settle();
		expect([w.opened, w.running, [...w.signs]]).toEqual([['b'], 'b', ['r2']]);
		expect(w.phases.at(-1)).toBe('recording');
	});

	test('Stop, then Start again right away: the new recording is shown as one', async () => {
		const { w, recorder, settle } = world();
		await recorder.start({ file: 'a' });
		const saved = recorder.stop();
		expect(w.running).toBeNull();
		await recorder.start({ file: 'b' });
		expect(await saved).toBe('a');
		await settle();
		expect([w.running, [...w.signs], w.phases.at(-1), recorder.busy()]).toEqual(['b', ['r2'], 'recording', true]);
	});
});

describe('a lost connection', () => {
	test('a short one leaves no hole', async () => {
		const { w, recorder, wait } = world();
		await recorder.start({ file: 'a' });
		await wait(10_000);
		w.connected = false; await wait(40_000);
		expect(w.running).toBe('a');
		w.connected = true; await wait(5_000);
		expect([w.running, w.ended, recorder.elapsedMs()]).toEqual(['a', [], 55_000]);
		// Confirmed again, so the next drop has its full minute.
		w.connected = false; await wait(SIGN_LASTS_MS - 5_000);
		expect(w.running).toBe('a');
	});

	test('a long one pauses, and it goes on once the sign is confirmed again', async () => {
		const { w, recorder, wait, settle } = world();
		await recorder.start({ file: 'a' });
		w.connected = false; await wait(SIGN_LASTS_MS + 2_000);
		expect([w.running, w.phases.at(-1)]).toEqual([null, 'paused']);
		w.signs.clear(); // the server's time is over too
		await wait(120_000);
		w.connected = true; w.answers = false; await wait(4_000);
		expect(w.running).toBeNull();
		w.answers = true; await wait(4_000); await settle();
		expect([w.running, w.signs.size, w.phases.at(-1)]).toEqual(['a', 1, 'recording']);
		expect(recorder.elapsedMs()).toBeLessThan(SIGN_LASTS_MS + 6_000);
	});

	test('back, but never back in the call: it ends and is saved', async () => {
		const { w, recorder, wait } = world();
		await recorder.start({ file: 'a' });
		w.connected = false; w.call = null; await wait(20_000);
		w.connected = true; await wait(60_000);
		expect([w.running, w.ended, recorder.busy()]).toEqual([null, ['call-ended'], false]);
	});

	test('the call did not outlive the lost connection: a direct one ends at once, a group is joined again', async () => {
		for (const [scope, ended] of [['direct', ['sign-refused']], ['group', []]] as const) {
			const { w, recorder, wait } = world();
			w.call = { key: 'it', scope, rooms: [] };
			await recorder.start({ file: 'a' });
			w.connected = false; w.out = true; await wait(3000);
			w.connected = true; await wait(5000);
			expect([scope, w.ended]).toEqual([scope, [...ended]]);
			if (scope === 'direct') continue;
			w.out = false; await wait(5000);
			expect([w.running, w.ended]).toEqual(['a', []]);
		}
	});

	test('the server refuses the sign for good: it ends and is saved', async () => {
		const { w, recorder, wait } = world();
		await recorder.start({ file: 'a' });
		w.connected = false; await wait(5_000);
		w.connected = true; w.answers = false; await wait(40_000);
		expect([w.running, w.ended]).toEqual([null, ['sign-refused']]);
	});
});

describe('the call changes', () => {
	test('the other one hangs up: it ends at once and is saved', async () => {
		const { w, recorder, settle } = world();
		await recorder.start({ file: 'a' });
		w.call = null; recorder.look(); await settle();
		expect([w.running, w.ended, w.signs.size, w.phases.at(-1)]).toEqual([null, ['call-ended'], 0, 'idle']);
	});

	test('a voice room is left for a direct call: the direct call is not recorded', async () => {
		const { w, recorder, settle } = world();
		w.call = { key: 'channel', scope: 'channel', rooms: ['one'] };
		await recorder.start({ file: 'a' });
		w.call = { key: 'direct:cat', scope: 'direct', rooms: [] }; recorder.look(); await settle();
		expect([w.running, w.ended]).toEqual([null, ['call-ended']]);
	});

	test('one more room is heard: it waits until the people there are told', async () => {
		const { w, recorder, settle, release } = world();
		w.call = { key: 'channel', scope: 'channel', rooms: ['one'] };
		await recorder.start({ file: 'a' });
		w.now = 10_000; w.holding = true;
		w.call = { ...w.call, rooms: ['one', 'two'] }; recorder.look(); await settle();
		expect(w.running).toBeNull();
		await release();
		expect([w.running, w.ended]).toEqual(['a', []]);
	});

	test('a room less is heard: the recording runs on', async () => {
		const { w, recorder, settle } = world();
		w.call = { key: 'channel', scope: 'channel', rooms: ['one', 'two'] };
		await recorder.start({ file: 'a' });
		w.now = 10_000;
		w.call = { ...w.call, rooms: ['two'] }; recorder.look();
		expect(w.running).toBe('a');
		await settle();
		expect([w.running, w.phases.includes('paused')]).toEqual(['a', false]);
	});
});
