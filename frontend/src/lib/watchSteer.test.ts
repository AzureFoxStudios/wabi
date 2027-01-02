import { expect, test } from 'bun:test';
import { createSteer, YT, type Order, type RoomNow } from './watchSteer';

/**
 * A player that behaves like YouTube's: every jump loads for `loads` seconds, a jump while it
 * loads starts the loading again, and it says "playing" only when it really runs.
 */
function world({ loads = 0.4, duration = 600, at = 0, room = { at: 0, playing: true } as RoomNow } = {}) {
	const steer = createSteer();
	const orders: (Order & { t: number })[] = [];
	const player = { state: YT.unstarted as number, at, duration, rate: 1, ready: 0, obeys: true, rates: true };
	let t = 0;
	let inSight = true;
	const load = () => {
		player.state = YT.loading;
		player.ready = t + loads * 1000;
	};
	const obey = (order: Order) => {
		if (Object.keys(order).length) orders.push({ ...order, t });
		if (order.rate && player.rates) player.rate = order.rate;
		if (order.seek !== undefined) {
			player.at = order.seek;
			if (player.state !== YT.paused || order.play) load();
		}
		if (order.pause) player.state = YT.paused;
		if (order.play && player.obeys && player.state !== YT.loading) load();
	};
	return {
		steer, player, orders, room,
		get gap() { return room.at - player.at; },
		get t() { return t; },
		look(seen: boolean) { inSight = seen; if (seen) steer.hurry(); },
		stall(seconds: number) { player.state = YT.loading; player.ready = t + seconds * 1000; },
		/** Runs on in steps of 50 ms; twice a second the steer looks. */
		run(seconds: number, each?: () => void) {
			for (let i = 0; i < seconds * 20; i++) {
				t += 50;
				if (room.playing) room.at += 0.05;
				if (player.state === YT.loading && t >= player.ready) player.state = YT.playing;
				else if (player.state === YT.playing) player.at += 0.05 * player.rate;
				if (player.at >= player.duration) { player.at = player.duration; player.state = YT.ended; }
				if (t % 500 === 0) obey(steer.step(t, { state: player.state, at: player.at, duration: player.duration }, room, inSight));
				each?.();
			}
		}
	};
}
const jumps = (w: ReturnType<typeof world>) => w.orders.filter((order) => order.seek !== undefined).length;

test('it starts, and a little behind is caught up without a jump', () => {
	const w = world({ loads: 1.2 });
	w.run(12);
	expect(Math.abs(w.gap)).toBeLessThan(0.15);
	expect(jumps(w)).toBe(0);
	expect(w.orders.filter((order) => order.rate).map((order) => order.rate)).toEqual([1.25, 1]);
	w.run(60);
	expect(w.orders.at(-1)!.t).toBeLessThan(13_000);
});

test('who comes late jumps once', () => {
	const w = world({ room: { at: 300, playing: true } });
	w.run(6);
	expect(Math.abs(w.gap)).toBeLessThan(0.5);
	expect(jumps(w)).toBe(1);
});

test('five seconds of loading are left alone and then made good', () => {
	const w = world();
	w.run(10);
	const before = w.orders.length;
	w.stall(5);
	w.run(4.9);
	expect(w.orders.length).toBe(before);
	w.run(6);
	expect(Math.abs(w.gap)).toBeLessThan(0.7);
	expect(jumps(w)).toBe(1);
});

test('a line that needs three seconds for every jump gets there with the second', () => {
	const w = world({ loads: 3, room: { at: 100, playing: true } });
	w.run(25);
	expect(Math.abs(w.gap)).toBeLessThan(0.5);
	expect(jumps(w)).toBe(2);
	const [first, second] = w.orders.filter((order) => order.seek !== undefined);
	expect(second.t - first.t).toBeGreaterThanOrEqual(3_000);
});

test('the slow word comes after ten seconds and goes as soon as it is in step', () => {
	const w = world();
	w.run(5);
	w.stall(14);
	w.run(9);
	expect(w.steer.slow).toBe(false);
	w.run(2);
	expect(w.steer.slow).toBe(true);
	w.run(3.5);
	const back = { slow: 0 };
	w.run(8, () => { if (w.player.state === YT.playing && Math.abs(w.gap) < 0.2 && w.steer.slow) back.slow += 1; });
	// At most one look later.
	expect(back.slow).toBeLessThanOrEqual(10);
	expect(w.steer.slow).toBe(false);
});

test('a jump of somebody else reaches a player that still loads the last one', () => {
	const w = world({ loads: 2.5 });
	w.run(10);
	w.room.at = 200; w.steer.hurry(); w.run(0.5);
	w.room.at = 400; w.steer.hurry(); w.run(0.5);
	expect(w.orders.filter((order) => order.seek !== undefined && order.t > 10_000).map((order) => Math.round(order.seek! / 100))).toEqual([2, 4]);
	w.run(12);
	expect(Math.abs(w.gap)).toBeLessThan(0.3);
});

test('a pause stands still on the same picture, and it goes on', () => {
	const w = world();
	w.run(10);
	w.room.playing = false; w.room.at = 12; w.steer.hurry(); w.run(3);
	expect([w.player.state, w.player.at]).toEqual([YT.paused, 12]);
	w.room.playing = true; w.steer.hurry(); w.run(4);
	expect(w.player.state).toBe(YT.playing);
	expect(Math.abs(w.gap)).toBeLessThan(0.5);
});

test('a phone that locks its screen is left alone and comes back to the right second', () => {
	const w = world();
	w.run(10);
	w.look(false);
	w.player.state = YT.paused;
	const before = w.orders.length;
	w.run(30);
	expect([w.orders.length, w.steer.slow]).toEqual([before, false]);
	w.look(true);
	w.run(4);
	expect(Math.abs(w.gap)).toBeLessThan(0.7);
	// What the room stopped goes on behind another tab too.
	w.room.playing = false; w.run(2); w.look(false); w.room.playing = true; w.run(3);
	expect(w.player.state).toBe(YT.playing);
});

test('an advertisement keeps the picture, and the video is found again after it', () => {
	const w = world({ room: { at: 50, playing: true } });
	w.player.state = YT.playing;
	w.player.rate = 0;
	w.player.rates = false;
	w.run(8);
	expect(jumps(w)).toBe(0);
	w.player.rate = 1;
	w.player.rates = true;
	w.run(5);
	expect(Math.abs(w.gap)).toBeLessThan(0.5);
});

test('a browser that wants a click first is noticed, and loading is not taken for it', () => {
	const w = world();
	w.player.obeys = false;
	w.run(1);
	expect(w.steer.standsStill(w.t)).toBe(false);
	w.run(1.5);
	expect(w.steer.standsStill(w.t)).toBe(true);
	const slow = world({ loads: 6 });
	slow.run(4);
	expect(slow.steer.standsStill(slow.t)).toBe(false);
});

test('a live stream is never pushed around', () => {
	for (const grows of [0, 1]) {
		const w = world({ duration: grows ? 3_600 : 0, at: 3_500, room: { at: 20, playing: true } });
		w.player.duration = grows ? 3_600 : 0;
		const real = w.player.duration;
		// A stream without a length would end the made-up player at once.
		if (!grows) w.player.duration = Infinity;
		const look = w.steer.step;
		let seen = 0;
		for (let t = 500; t <= 30_000; t += 500) {
			w.player.at += 0.5;
			const order = look(t, { state: YT.playing, at: w.player.at, duration: grows ? real + Math.floor(t / 2_000) * 2 : 0 }, { at: 20 + t / 1000, playing: true });
			if (order.seek !== undefined && t > 8_000) seen += 1;
		}
		expect([w.steer.live, seen]).toEqual([true, 0]);
	}
});

test('the last seconds are played, not jumped over', () => {
	const w = world({ duration: 60 });
	w.run(20);
	w.stall(1.5);
	w.run(37);
	const before = jumps(w);
	w.run(5);
	expect([w.player.state, jumps(w)]).toEqual([YT.ended, before]);
});

test('a player that takes no other speed jumps after a while', () => {
	const w = world({ loads: 1 });
	w.player.rates = false;
	w.run(40);
	expect(Math.abs(w.gap)).toBeLessThan(0.3);
	expect(jumps(w)).toBeLessThan(3);
});
