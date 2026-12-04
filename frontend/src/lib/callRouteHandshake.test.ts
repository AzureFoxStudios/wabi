/**
 * Direct-call route handshake: which route two Call route settings agree on,
 * and when a direct call leaves the direct route.
 */
import { describe, expect, test } from 'bun:test';
import {
	DIRECT_CONNECT_DEADLINE_MS,
	DIRECT_DISCONNECT_GRACE_MS,
	DirectRouteTracker,
	agreeDirectRoute,
	directRoutesFor,
	parseDirectRoutePlan,
	parseDirectRoutes,
	planPermits,
	planWithinOffer,
	type DirectCallRoute,
	type DirectRoutePlan
} from './callRouteHandshake';

const MODES = ['auto', 'p2p-only', 'wabidb', 'sfu-preferred'] as const;

describe('routes a Call route setting permits', () => {
	test('Automatic prefers direct and keeps this server as the fallback', () => {
		expect(directRoutesFor('auto', true)).toEqual(['p2p', 'wabidb']);
	});

	test('the strict settings permit exactly one route', () => {
		expect(directRoutesFor('p2p-only', true)).toEqual(['p2p']);
		expect(directRoutesFor('wabidb', true)).toEqual(['wabidb']);
	});

	test('media server first means this server first for a 1:1 call', () => {
		expect(directRoutesFor('sfu-preferred', true)).toEqual(['wabidb', 'p2p']);
	});

	test('an unknown stored value behaves like Automatic', () => {
		expect(directRoutesFor('something-else', true)).toEqual(['p2p', 'wabidb']);
	});

	test('a web engine without WebRTC never offers direct', () => {
		for (const mode of MODES) expect(directRoutesFor(mode, false)).not.toContain('p2p');
		expect(directRoutesFor('auto', false)).toEqual(['wabidb']);
		expect(directRoutesFor('p2p-only', false)).toEqual([]);
	});
});

describe('agreeing one plan from two settings', () => {
	const agree = (caller: string, callee: string, callerPc = true, calleePc = true) =>
		agreeDirectRoute(directRoutesFor(caller, callerPc), directRoutesFor(callee, calleePc));

	test('two Automatic devices go direct and fall back to this server', () => {
		expect(agree('auto', 'auto')).toEqual({ primary: 'p2p', fallback: 'wabidb' });
	});

	test('server-only on either side keeps the whole call on the server', () => {
		for (const other of ['auto', 'wabidb', 'sfu-preferred']) {
			expect(agree('wabidb', other)).toEqual({ primary: 'wabidb', fallback: null });
			expect(agree(other, 'wabidb')).toEqual({ primary: 'wabidb', fallback: null });
		}
	});

	test('direct-only on either side means direct with no server fallback', () => {
		for (const other of ['auto', 'p2p-only', 'sfu-preferred']) {
			expect(agree('p2p-only', other)).toEqual({ primary: 'p2p', fallback: null });
			expect(agree(other, 'p2p-only')).toEqual({ primary: 'p2p', fallback: null });
		}
	});

	test('direct-only and server-only cannot agree', () => {
		expect(agree('p2p-only', 'wabidb')).toBeNull();
		expect(agree('wabidb', 'p2p-only')).toBeNull();
	});

	test('a device without WebRTC pulls an Automatic call onto the server and cannot join a direct-only one', () => {
		expect(agree('auto', 'auto', true, false)).toEqual({ primary: 'wabidb', fallback: null });
		expect(agree('auto', 'auto', false, true)).toEqual({ primary: 'wabidb', fallback: null });
		expect(agree('p2p-only', 'auto', true, false)).toBeNull();
	});

	test('if either side prefers the server, the server is tried first', () => {
		expect(agree('auto', 'sfu-preferred')).toEqual({ primary: 'wabidb', fallback: 'p2p' });
		expect(agree('sfu-preferred', 'auto')).toEqual({ primary: 'wabidb', fallback: 'p2p' });
	});

	test('both sides compute the same plan and it only uses routes each offered', () => {
		for (const caller of MODES) for (const callee of MODES) {
			const offered = directRoutesFor(caller, true);
			const answered = directRoutesFor(callee, true);
			const plan = agreeDirectRoute(offered, answered);
			if (!plan) continue;
			expect(planWithinOffer(plan, offered)).toBe(true);
			expect(planWithinOffer(plan, answered)).toBe(true);
			expect(plan.fallback).not.toBe(plan.primary);
		}
	});
});

describe('values received from the other side', () => {
	test('route lists are bounded to the known words, without repeats', () => {
		expect(parseDirectRoutes(['p2p', 'wabidb'])).toEqual(['p2p', 'wabidb']);
		expect(parseDirectRoutes(['wabidb'])).toEqual(['wabidb']);
		for (const bad of [undefined, null, 'p2p', [], ['sfu'], ['p2p', 'p2p'], ['p2p', 'wabidb', 'p2p'], [1], [{ route: 'p2p' }]]) {
			expect(parseDirectRoutes(bad)).toBeNull();
		}
	});

	test('a plan needs a known primary and a different or absent fallback', () => {
		expect(parseDirectRoutePlan('p2p', 'wabidb')).toEqual({ primary: 'p2p', fallback: 'wabidb' });
		expect(parseDirectRoutePlan('wabidb', null)).toEqual({ primary: 'wabidb', fallback: null });
		expect(parseDirectRoutePlan('wabidb', undefined)).toEqual({ primary: 'wabidb', fallback: null });
		expect(parseDirectRoutePlan(undefined, undefined)).toBeNull();
		expect(parseDirectRoutePlan('sfu', null)).toBeNull();
		expect(parseDirectRoutePlan('p2p', 'p2p')).toBeNull();
		expect(parseDirectRoutePlan('p2p', 'everything')).toBeNull();
	});

	test('a plan outside what this device offered is refused', () => {
		expect(planWithinOffer({ primary: 'p2p', fallback: null }, ['wabidb'])).toBe(false);
		expect(planWithinOffer({ primary: 'wabidb', fallback: 'p2p' }, ['wabidb'])).toBe(false);
		expect(planWithinOffer({ primary: 'wabidb', fallback: null }, ['p2p', 'wabidb'])).toBe(true);
	});

	test('an un-negotiated call is not restricted; a server-only plan forbids direct', () => {
		expect(planPermits(null, 'p2p')).toBe(true);
		expect(planPermits({ primary: 'wabidb', fallback: null }, 'p2p')).toBe(false);
		expect(planPermits({ primary: 'wabidb', fallback: 'p2p' }, 'p2p')).toBe(true);
	});
});

/** A tracker with hand-driven timers and a log of what it asked the call engine to do. */
function harness() {
	const log: string[] = [];
	let nextId = 1;
	const timers = new Map<number, { run: () => void; ms: number }>();
	const tracker = new DirectRouteTracker({
		switchToRelay: (peer, byPeer) => log.push(`relay:${peer}:${byPeer ? 'peer' : 'self'}`),
		notifyPeer: (peer, route) => log.push(`notify:${peer}:${route}`),
		directOnlyFailed: (peer, reason) => log.push(`direct-only-failed:${peer}:${reason}`),
		setTimer: (run, ms) => { const id = nextId++; timers.set(id, { run, ms }); return id; },
		clearTimer: (handle) => { timers.delete(handle as number); }
	});
	const fire = (ms: number) => {
		for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.run(); }
	};
	return { tracker, log, timers, fire };
}

const DIRECT_FIRST: DirectRoutePlan = { primary: 'p2p', fallback: 'wabidb' };
const DIRECT_ONLY: DirectRoutePlan = { primary: 'p2p', fallback: null };
const SERVER_ONLY: DirectRoutePlan = { primary: 'wabidb', fallback: null };
const SERVER_FIRST: DirectRoutePlan = { primary: 'wabidb', fallback: 'p2p' };

describe('when a direct call leaves the direct route', () => {
	test('a direct call that connects in time stays direct and arms nothing further', () => {
		const { tracker, log, timers } = harness();
		tracker.begin('bob', DIRECT_FIRST);
		expect([...timers.values()].map((timer) => timer.ms)).toEqual([DIRECT_CONNECT_DEADLINE_MS]);
		tracker.directConnected('bob');
		expect(timers.size).toBe(0);
		expect(tracker.routeFor('bob')).toBe('p2p');
		expect(log).toEqual([]);
	});

	test('a direct call that never connects tells the peer and moves to the server once', () => {
		const { tracker, log, fire } = harness();
		tracker.begin('bob', DIRECT_FIRST);
		fire(DIRECT_CONNECT_DEADLINE_MS);
		expect(log).toEqual(['notify:bob:wabidb', 'relay:bob:self']);
		expect(tracker.routeFor('bob')).toBe('wabidb');
		// Late connection events from the closed direct attempt change nothing.
		tracker.directFailed('bob');
		tracker.directDisconnected('bob');
		tracker.peerSwitched('bob', 'wabidb');
		expect(log).toHaveLength(2);
	});

	test('a failed connection falls back at once, without waiting for the deadline', () => {
		const { tracker, log, timers } = harness();
		tracker.begin('bob', DIRECT_FIRST);
		tracker.directFailed('bob');
		expect(log).toEqual(['notify:bob:wabidb', 'relay:bob:self']);
		expect(timers.size).toBe(0);
	});

	test('a mid-call drop gets a grace period; recovery cancels it, silence falls back', () => {
		const { tracker, log, timers, fire } = harness();
		tracker.begin('bob', DIRECT_FIRST);
		tracker.directConnected('bob');
		tracker.directDisconnected('bob');
		tracker.directDisconnected('bob');
		expect([...timers.values()].map((timer) => timer.ms)).toEqual([DIRECT_DISCONNECT_GRACE_MS]);
		tracker.directConnected('bob');
		expect(timers.size).toBe(0);
		expect(log).toEqual([]);

		tracker.directDisconnected('bob');
		fire(DIRECT_DISCONNECT_GRACE_MS);
		expect(log).toEqual(['notify:bob:wabidb', 'relay:bob:self']);
	});

	test('when the peer moves first this side follows without echoing the notice back', () => {
		const { tracker, log, timers } = harness();
		tracker.begin('bob', DIRECT_FIRST);
		tracker.peerSwitched('bob', 'wabidb');
		expect(log).toEqual(['relay:bob:peer']);
		expect(timers.size).toBe(0);
		expect(tracker.routeFor('bob')).toBe('wabidb');
	});

	test('a peer cannot pull a direct-only call onto the server', () => {
		const { tracker, log } = harness();
		tracker.begin('bob', DIRECT_ONLY);
		tracker.peerSwitched('bob', 'wabidb');
		expect(log).toEqual([]);
		expect(tracker.routeFor('bob')).toBe('p2p');
	});

	test('a direct-only call that cannot connect reports it once and never touches the server', () => {
		const { tracker, log, fire } = harness();
		tracker.begin('bob', DIRECT_ONLY);
		fire(DIRECT_CONNECT_DEADLINE_MS);
		tracker.directFailed('bob');
		expect(log).toEqual(['direct-only-failed:bob:timeout']);
		expect(tracker.routeFor('bob')).toBe('p2p');
	});

	test('a server-first call arms no direct deadline and ignores direct connection events', () => {
		for (const plan of [SERVER_ONLY, SERVER_FIRST]) {
			const { tracker, log, timers } = harness();
			tracker.begin('bob', plan);
			expect(timers.size).toBe(0);
			tracker.directFailed('bob');
			tracker.directDisconnected('bob');
			tracker.peerSwitched('bob', 'wabidb');
			expect(log).toEqual([]);
			expect(tracker.routeFor('bob')).toBe('wabidb');
		}
	});

	test('events and notices about another person are ignored', () => {
		const { tracker, log, timers } = harness();
		tracker.begin('bob', DIRECT_FIRST);
		tracker.directFailed('mallory');
		tracker.peerSwitched('mallory', 'wabidb');
		tracker.end('mallory');
		expect(log).toEqual([]);
		expect(timers.size).toBe(1);
		expect(tracker.planFor('mallory')).toBeNull();
	});

	test('ending the call cancels the pending deadline', () => {
		const { tracker, log, timers, fire } = harness();
		tracker.begin('bob', DIRECT_FIRST);
		tracker.end('bob');
		expect(timers.size).toBe(0);
		fire(DIRECT_CONNECT_DEADLINE_MS);
		expect(log).toEqual([]);
		expect(tracker.planFor('bob')).toBeNull();
	});

	test('a new call replaces the old one and its timers', () => {
		const { tracker, log, timers, fire } = harness();
		tracker.begin('bob', DIRECT_FIRST);
		tracker.begin('carol', DIRECT_FIRST);
		expect(timers.size).toBe(1);
		fire(DIRECT_CONNECT_DEADLINE_MS);
		expect(log).toEqual(['notify:carol:wabidb', 'relay:carol:self']);
	});

	test('a server-first call whose relay fails is followed on its direct fallback', () => {
		const { tracker, log, timers } = harness();
		tracker.begin('bob', SERVER_FIRST);
		// Still on the server: a direct failure is not this call's.
		tracker.directFailed('bob');
		expect(log).toEqual([]);
		expect(tracker.relayFailed('bob')).toBe(true);
		expect(tracker.routeFor('bob')).toBe('p2p');
		expect([...timers.values()].map((timer) => timer.ms)).toEqual([DIRECT_CONNECT_DEADLINE_MS]);
		tracker.directFailed('bob');
		tracker.directFailed('bob');
		expect(log).toEqual(['direct-only-failed:bob:failed']);
		expect(timers.size).toBe(0);
	});

	test('the direct fallback of a server-first call has a connect deadline, cleared on connecting', () => {
		const first = harness();
		first.tracker.begin('bob', SERVER_FIRST);
		first.tracker.relayFailed('bob');
		first.fire(DIRECT_CONNECT_DEADLINE_MS);
		expect(first.log).toEqual(['direct-only-failed:bob:timeout']);

		const second = harness();
		second.tracker.begin('bob', SERVER_FIRST);
		second.tracker.relayFailed('bob');
		second.tracker.directConnected('bob');
		expect(second.timers.size).toBe(0);
		expect(second.log).toEqual([]);
	});

	test('a failed relay moves no call that has no direct fallback', () => {
		const { tracker, timers } = harness();
		tracker.begin('bob', SERVER_ONLY);
		expect(tracker.relayFailed('bob')).toBe(false);
		expect(tracker.relayFailed('carol')).toBe(false);
		expect(tracker.routeFor('bob')).toBe('wabidb');
		expect(timers.size).toBe(0);
	});
});

describe('which direct connections a plan allows', () => {
	const cases: Array<[string, DirectRoutePlan | null, { direct: boolean; offer: boolean }]> = [
		['no plan (older app or server)', null, { direct: true, offer: true }],
		['direct first', DIRECT_FIRST, { direct: true, offer: true }],
		['direct only', DIRECT_ONLY, { direct: true, offer: true }],
		['server only', SERVER_ONLY, { direct: false, offer: false }],
		['server first', SERVER_FIRST, { direct: true, offer: true }]
	];
	for (const [name, plan, want] of cases) {
		test(name, () => {
			const { tracker } = harness();
			if (plan) tracker.begin('bob', plan);
			expect(tracker.permitsDirect('bob')).toBe(want.direct);
			expect(tracker.acceptsDirectOffer('bob')).toBe(want.offer);
		});
	}

	test('after a direct-first call falls back, a late direct call offer is not answered', () => {
		const { tracker, fire } = harness();
		tracker.begin('bob', DIRECT_FIRST);
		fire(DIRECT_CONNECT_DEADLINE_MS);
		expect(tracker.acceptsDirectOffer('bob')).toBe(false);
		// Screen share and camera may still open a direct connection: the plan permits it.
		expect(tracker.permitsDirect('bob')).toBe(true);
	});

	test('a plan never restricts a different person', () => {
		const { tracker } = harness();
		tracker.begin('bob', SERVER_ONLY);
		expect(tracker.permitsDirect('carol')).toBe(true);
		expect(tracker.acceptsDirectOffer('carol')).toBe(true);
	});
});

// Keep the route words in one place: the server validates the same two.
const _routes: DirectCallRoute[] = ['p2p', 'wabidb'];
void _routes;
