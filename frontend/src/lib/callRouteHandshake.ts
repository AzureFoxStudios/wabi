/**
 * Route handshake for 1:1 (direct) calls.
 *
 * A direct call can travel two ways: straight between the two devices (`p2p`,
 * WebRTC) or through this server's relay (`wabidb`). The Call route setting is
 * stored per device, so the two sides have to agree before either connects.
 * Without that, one side joins the relay while the other waits for a WebRTC
 * offer, and the call is silent.
 *
 * The caller sends the routes its setting permits with `call-initiate`. The
 * person answering picks one plan from both lists and returns it with
 * `call-answer`. Both then follow the same plan: its primary route first, its
 * fallback only if the primary cannot connect.
 *
 * Community voice and group calls are not negotiated here. Voice channels never
 * use direct P2P (the server could not enforce mute/deafen), and group calls
 * keep their own relay-first chain in `callingFallback.ts`.
 *
 * This module is pure (no stores, no sockets) so the agreement and the
 * fallback timing can be unit tested without a browser.
 */
import type { CallTransportMode } from './mediaRuntime';

export type DirectCallRoute = 'p2p' | 'wabidb';

export interface DirectRoutePlan {
	/** Tried first by both sides. */
	primary: DirectCallRoute;
	/** Used by both sides if the primary cannot connect; null means none. */
	fallback: DirectCallRoute | null;
}

/** How long a direct connection may take to come up before the call falls back. */
export const DIRECT_CONNECT_DEADLINE_MS = 8000;
/** How long a connected direct call may stay disconnected before it falls back. */
export const DIRECT_DISCONNECT_GRACE_MS = 5000;

const KNOWN_ROUTES: readonly DirectCallRoute[] = ['p2p', 'wabidb'];

function isRoute(value: unknown): value is DirectCallRoute {
	return typeof value === 'string' && (KNOWN_ROUTES as readonly string[]).includes(value);
}

/**
 * The routes one device permits for a direct call, most preferred first.
 *
 * - `auto`: direct first, this server if direct cannot connect.
 * - `p2p-only`: direct, never the server.
 * - `wabidb`: this server, never direct (the other person is not shown this
 *   device's network address).
 * - `sfu-preferred`: LiveKit has no 1:1 rooms, so "media server first" means
 *   this server's relay first, then direct.
 *
 * `peerConnections` is false in a web engine without WebRTC (the Linux desktop
 * app); only the relay is possible there.
 */
export function directRoutesFor(mode: CallTransportMode | string, peerConnections: boolean): DirectCallRoute[] {
	const routes: DirectCallRoute[] =
		mode === 'p2p-only' ? ['p2p']
		: mode === 'wabidb' ? ['wabidb']
		: mode === 'sfu-preferred' ? ['wabidb', 'p2p']
		: ['p2p', 'wabidb'];
	return peerConnections ? routes : routes.filter((route) => route !== 'p2p');
}

/** Validate a route list received from the other side. Null means "not a route offer". */
export function parseDirectRoutes(value: unknown): DirectCallRoute[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > KNOWN_ROUTES.length) return null;
	const routes: DirectCallRoute[] = [];
	for (const item of value) {
		if (!isRoute(item) || routes.includes(item)) return null;
		routes.push(item);
	}
	return routes;
}

/** Validate a plan received from the other side. Null means "no plan" (an older app or server). */
export function parseDirectRoutePlan(primary: unknown, fallback: unknown): DirectRoutePlan | null {
	if (!isRoute(primary)) return null;
	if (fallback == null) return { primary, fallback: null };
	if (!isRoute(fallback) || fallback === primary) return null;
	return { primary, fallback };
}

/**
 * Pick the one plan both sides follow, or null when no route is permitted by
 * both (one side is direct-only and the other is server-only).
 *
 * With both routes in common the call goes direct only when both sides prefer
 * direct; if either prefers the server, the server is tried first.
 */
export function agreeDirectRoute(caller: DirectCallRoute[], callee: DirectCallRoute[]): DirectRoutePlan | null {
	const common = caller.filter((route) => callee.includes(route));
	if (common.length === 0) return null;
	if (common.length === 1) return { primary: common[0], fallback: null };
	const primary: DirectCallRoute = caller[0] === 'p2p' && callee[0] === 'p2p' ? 'p2p' : 'wabidb';
	return { primary, fallback: primary === 'p2p' ? 'wabidb' : 'p2p' };
}

/** A returned plan may only use routes this device offered. */
export function planWithinOffer(plan: DirectRoutePlan, offered: DirectCallRoute[]): boolean {
	return offered.includes(plan.primary) && (plan.fallback === null || offered.includes(plan.fallback));
}

/** Whether a plan lets this call use a route at all. No plan means an un-negotiated call: not restricted. */
export function planPermits(plan: DirectRoutePlan | null | undefined, route: DirectCallRoute): boolean {
	return !plan || plan.primary === route || plan.fallback === route;
}

export type DirectUnavailableReason = 'timeout' | 'failed' | 'lost';

export interface DirectRouteTrackerDeps {
	/** Move this side onto the server relay. `byPeer` is true when the other side moved first. */
	switchToRelay: (peerId: string, byPeer: boolean) => void;
	/** Tell the other side this device moved, so both end on the same route. */
	notifyPeer: (peerId: string, route: DirectCallRoute) => void;
	/** Direct could not connect and the plan has no fallback. */
	directOnlyFailed: (peerId: string, reason: DirectUnavailableReason) => void;
	setTimer?: (run: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
}

interface TrackedCall {
	peerId: string;
	plan: DirectRoutePlan;
	route: DirectCallRoute;
	connectTimer: unknown;
	graceTimer: unknown;
	everConnected: boolean;
	reportedFailure: boolean;
}

/**
 * Follows one negotiated direct call and decides when it leaves the direct
 * route. It never touches media itself: it calls back into the call engine.
 *
 * Only one direct call exists at a time, so it tracks one peer.
 */
export class DirectRouteTracker {
	private call: TrackedCall | null = null;
	private readonly setTimer: (run: () => void, ms: number) => unknown;
	private readonly clearTimer: (handle: unknown) => void;

	constructor(private readonly deps: DirectRouteTrackerDeps) {
		this.setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms));
		this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
	}

	/** Start following a call that both sides agreed a plan for. */
	begin(peerId: string, plan: DirectRoutePlan): void {
		this.end();
		const call: TrackedCall = {
			peerId, plan, route: plan.primary, connectTimer: null, graceTimer: null,
			everConnected: false, reportedFailure: false
		};
		this.call = call;
		if (plan.primary === 'p2p') {
			call.connectTimer = this.setTimer(() => {
				if (this.call !== call) return;
				call.connectTimer = null;
				this.directUnavailable(call, 'timeout');
			}, DIRECT_CONNECT_DEADLINE_MS);
		}
	}

	/** Forget the call (ended, failed or replaced). */
	end(peerId?: string): void {
		const call = this.call;
		if (!call || (peerId !== undefined && call.peerId !== peerId)) return;
		this.clearTimers(call);
		this.call = null;
	}

	planFor(peerId: string): DirectRoutePlan | null {
		return this.call?.peerId === peerId ? this.call.plan : null;
	}

	/** The route this call is on now, or null when the call was not negotiated. */
	routeFor(peerId: string): DirectCallRoute | null {
		return this.call?.peerId === peerId ? this.call.route : null;
	}

	/** Whether the plan lets this call open a direct connection at all (camera, screen share). */
	permitsDirect(peerId: string): boolean {
		return planPermits(this.planFor(peerId), 'p2p');
	}

	/**
	 * Whether a direct *call* offer from this peer should be answered. An
	 * un-negotiated call answers as before. A direct-first call answers only
	 * while it is still on the direct route (never after it fell back). A
	 * server-first call answers only if direct is its fallback.
	 */
	acceptsDirectOffer(peerId: string): boolean {
		const call = this.call?.peerId === peerId ? this.call : null;
		if (!call) return true;
		return call.plan.primary === 'p2p' ? call.route === 'p2p' : call.plan.fallback === 'p2p';
	}

	directConnected(peerId: string): void {
		const call = this.onDirect(peerId);
		if (!call) return;
		call.everConnected = true;
		this.clearTimers(call);
	}

	/** A connected direct call lost its path. It may heal by itself, so wait before falling back. */
	directDisconnected(peerId: string): void {
		const call = this.onDirect(peerId);
		if (!call || call.graceTimer !== null || !call.everConnected) return;
		call.graceTimer = this.setTimer(() => {
			if (this.call !== call) return;
			call.graceTimer = null;
			this.directUnavailable(call, 'lost');
		}, DIRECT_DISCONNECT_GRACE_MS);
	}

	directFailed(peerId: string): void {
		const call = this.onDirect(peerId);
		if (call) this.directUnavailable(call, 'failed');
	}

	/**
	 * A server-first call whose relay could not be set up continues on its direct fallback.
	 * From here the direct connection is the call: it gets the same connect deadline, and its
	 * failure is reported instead of leaving a call that looks active with no media.
	 */
	relayFailed(peerId: string): boolean {
		const call = this.call;
		if (!call || call.peerId !== peerId || call.route !== 'wabidb' || call.plan.primary !== 'wabidb' || call.plan.fallback !== 'p2p') return false;
		this.clearTimers(call);
		call.route = 'p2p';
		call.connectTimer = this.setTimer(() => {
			if (this.call !== call) return;
			call.connectTimer = null;
			this.directUnavailable(call, 'timeout');
		}, DIRECT_CONNECT_DEADLINE_MS);
		return true;
	}

	/** The other side reports it moved. Follow only onto a route the plan allows. */
	peerSwitched(peerId: string, route: unknown): void {
		const call = this.onDirect(peerId);
		if (!call || route !== 'wabidb' || call.plan.fallback !== 'wabidb') return;
		this.clearTimers(call);
		call.route = 'wabidb';
		this.deps.switchToRelay(peerId, true);
	}

	private onDirect(peerId: string): TrackedCall | null {
		const call = this.call;
		return call && call.peerId === peerId && call.route === 'p2p' ? call : null;
	}

	private directUnavailable(call: TrackedCall, reason: DirectUnavailableReason): void {
		this.clearTimers(call);
		if (call.plan.fallback === 'wabidb') {
			call.route = 'wabidb';
			this.deps.notifyPeer(call.peerId, 'wabidb');
			this.deps.switchToRelay(call.peerId, false);
			return;
		}
		if (call.reportedFailure) return;
		call.reportedFailure = true;
		this.deps.directOnlyFailed(call.peerId, reason);
	}

	private clearTimers(call: TrackedCall): void {
		if (call.connectTimer !== null) { this.clearTimer(call.connectTimer); call.connectTimer = null; }
		if (call.graceTimer !== null) { this.clearTimer(call.graceTimer); call.graceTimer = null; }
	}
}
