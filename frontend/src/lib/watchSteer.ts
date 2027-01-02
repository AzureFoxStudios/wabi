/**
 * Keeps one player at the second of the room. Twice a second it looks at the player and says what
 * to do; it never touches the player itself, so the rules can be tried with a made-up clock.
 *
 * Less than 0.3 s apart: nothing. Up to 2 s: a little faster or slower, until it fits. More: one
 * jump to where the room will be once it has loaded, and then patience, because every jump starts
 * the loading again.
 */
export const IN_STEP_SEC = 0.3;
export const SETTLED_SEC = 0.1;
export const JUMP_SEC = 2;
const WAITS_MS = [3_000, 6_000, 12_000];
/** As long as this without getting on, and the person gets a word about it. */
export const SLOW_MS = 10_000;
/** Asked to play and still standing: the browser wants a click first. */
export const STANDS_STILL_MS = 1_500;
/** What the first start takes, as long as nobody knows better. */
const STARTS_IN_SEC = 0.7;
/** Faster or slower for this long and still apart: then it jumps after all. */
const TRIED_RATE_MS = 12_000;

/** YouTube's numbers for what a player is doing. */
export const YT = { unstarted: -1, ended: 0, playing: 1, paused: 2, loading: 3, cued: 5 } as const;

export type PlayerNow = { state: number; at: number; duration: number };
export type RoomNow = { at: number; playing: boolean };
export type Order = { play?: true; pause?: true; seek?: number; rate?: number };

export function createSteer() {
	let lastAt = -1;
	let movedAt: number | null = null;
	let jumps = 0;
	let jumpedAt = 0;
	/** Where the last jump went, until the player runs on from there. */
	let target: number | null = null;
	/** What a jump takes here, in seconds: the next one lands that much further on. */
	let took = 0;
	let rate = 1;
	let rateSince = 0;
	let askedAt: number | null = null;
	let playedOnce = false;
	/** It stands because the room stood, not because a phone locked its screen. */
	let stoppedHere = false;
	let urgent = false;
	let lastDuration = 0;
	let grew = 0;
	let noLength = 0;
	let slow = false;

	const live = () => grew >= 3 || noLength >= 6;
	const steady = (order: Order): Order => {
		if (rate === 1) return order;
		rate = 1;
		return { ...order, rate: 1 };
	};
	const jump = (now: number, player: PlayerNow, room: RoomNow): Order => {
		jumps += 1;
		jumpedAt = now;
		rateSince = now;
		target = room.at + took;
		// Never past the end: that would skip the video for everybody.
		if (player.duration > 1) target = Math.min(target, player.duration - 1);
		return steady({ seek: target });
	};

	/** A live stream has no second to share: it has no length, or one that keeps growing. */
	function measure(duration: number): void {
		noLength = duration > 0 ? 0 : noLength + 1;
		const more = duration - lastDuration;
		if (lastDuration > 0 && more > 0.1 && more < 30) grew += 1;
		lastDuration = duration;
	}

	function paused(now: number, player: PlayerNow, room: RoomNow): Order {
		slow = false;
		target = null;
		jumps = 0;
		movedAt = now;
		stoppedHere = true;
		if (player.state === YT.playing || player.state === YT.loading) return steady({ pause: true });
		// Standing where the others stand, once it has a picture to show.
		if (player.state === YT.paused && !live() && Math.abs(room.at - player.at) > IN_STEP_SEC && now - jumpedAt > 1_000) {
			jumpedAt = now;
			return steady({ seek: room.at });
		}
		return steady({});
	}

	function step(now: number, player: PlayerNow, room: RoomNow, inSight = true): Order {
		const moving = player.state === YT.playing && lastAt >= 0 && player.at > lastAt + 0.02;
		lastAt = player.at;
		movedAt ??= now;
		if (moving) {
			movedAt = now;
			// It was made at the second of the room: what is missing at first is what loading takes here.
			const late = room.at - player.at;
			if (!playedOnce && target === null && room.playing && late > 0 && late < 10) took = late;
			playedOnce = true;
			askedAt = null;
			stoppedHere = false;
			measure(player.duration);
		}
		if (!room.playing) return paused(now, player, room);

		const gap = room.at - player.at;
		const hurried = urgent;
		urgent = false;
		// It plays its last seconds, or is over here. Whoever may tells the server; nothing to steer.
		if (!live() && player.duration > 0 && room.at >= player.duration && player.at > player.duration - 30 && player.state !== YT.paused) {
			if (player.state === YT.ended) movedAt = now;
			return steady({});
		}
		if (now - movedAt > SLOW_MS) slow = true;
		// Somebody jumped: that one doesn't wait until the last one has loaded.
		if (hurried && playedOnce && !live() && player.state !== YT.ended && Math.abs(room.at - (target ?? player.at)) > JUMP_SEC) {
			return { ...jump(now, player, room), ...(player.state === YT.paused ? { play: true as const } : {}) };
		}

		// Loading: every order would only start it again.
		if (player.state === YT.loading) {
			askedAt = null;
			return {};
		}
		if (player.state !== YT.playing) {
			// A phone that locks its screen stops its player. It goes on when somebody looks again.
			if (!inSight && player.state === YT.paused && !stoppedHere) {
				movedAt = now;
				return {};
			}
			// The first start in the middle of it: right away where the others will be by then.
			if (!playedOnce && askedAt === null && gap > 1 && player.state !== YT.ended && !live()) {
				askedAt = now;
				took = STARTS_IN_SEC;
				return { ...jump(now, player, room), play: true };
			}
			askedAt ??= now;
			return player.state === YT.ended ? { seek: room.at, play: true } : { play: true };
		}
		if (live()) {
			slow = false;
			return steady({});
		}
		// It says it plays and the second stands: an advertisement has the picture.
		if (!moving) return {};

		if (target !== null) {
			if (player.at > target && player.at < target + 5) {
				// It runs on from where the jump went: what is missing now is what the loading took.
				took = Math.min(10, Math.max(0, took + gap));
				target = null;
			} else if (now - jumpedAt < WAITS_MS[0]) return {};
		}
		const apart = Math.abs(gap);
		if (apart < IN_STEP_SEC) {
			slow = false;
			jumps = 0;
			return rate !== 1 && (apart < SETTLED_SEC || gap > 0 !== rate > 1) ? steady({}) : {};
		}
		if (apart <= JUMP_SEC) {
			const wanted = gap > 0 ? 1.25 : 0.75;
			if (rate !== wanted) {
				rate = wanted;
				rateSince = now;
				return { rate };
			}
			if (now - rateSince < TRIED_RATE_MS) return {};
		}
		if (jumps > 0 && now - jumpedAt < WAITS_MS[Math.min(jumps, WAITS_MS.length) - 1]) return {};
		return jump(now, player, room);
	}

	return {
		step,
		/** The room was moved, or somebody looks again: the next step doesn't wait its turn. */
		hurry(): void {
			jumps = 0;
			urgent = true;
		},
		get slow() {
			return slow;
		},
		get live() {
			return live();
		},
		/** It was asked to play, and the browser keeps it standing. */
		standsStill(now: number): boolean {
			return !playedOnce && askedAt !== null && now - askedAt > STANDS_STILL_MS;
		}
	};
}
export type Steer = ReturnType<typeof createSteer>;
