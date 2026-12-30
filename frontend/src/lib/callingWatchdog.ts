/**
 * Mid-call transport watchdog (calling-audit T3).
 *
 * Before: if the wabidb relay died mid-call you stayed broken until the
 * drain/reconnect heal happened to fire — no demotion, no promotion, no
 * health signal anywhere.
 *
 * The watchdog may move between Authority-observable transports automatically.
 * Direct P2P is a different trust boundary: server mute/deafen cannot be hard
 * enforced once browsers exchange RTP directly, so a watchdog MUST NOT silently
 * demote into P2P unless the owning call explicitly opts into that behaviour.
 */
import { callTransportState, callOfflineNotice } from './callingStateStores';
import { chainForMode } from './callingFallback';
import type { EffectiveCallTransport } from './mediaRuntime';

export interface WatchdogOptions {
	/** Current stored transport mode ('auto' | 'wabidb' | ...). */
	mode: string;
	/** The transport the call is currently riding. */
	active: EffectiveCallTransport;
	/** Attempt to establish `transport` anew. Throws on failure. */
	connect: (transport: EffectiveCallTransport) => Promise<void>;
	/** Tear down a failed/demoted transport cleanly. */
	disconnectCurrent?: () => Promise<void>;
	/** True when auto-promotion back to the primary is acceptable. */
	autoPromoteOk?: () => boolean;
	/**
	 * Explicit trust-boundary opt-in. Defaults false so community voice never
	 * becomes unenforceable direct RTP merely because a relay disappeared.
	 */
	allowP2pDemotion?: boolean;
	/** Grace window before declaring the primary dead (ms). */
	graceMs?: number;
	/** Probe interval while demoted (ms). */
	probeIntervalMs?: number;
}

export type WatchdogState = 'monitoring' | 'demoting' | 'demoted' | 'promoting' | 'stopped';

const GRACE_DEFAULT_MS = 8000;
const RELAY_LOST_NOTICE = 'Lost the connection to the call relay and could not reconnect. Leave and rejoin the call.';
// A cancelled recovery (socket gone, call left) belongs to its owner.
const isAbort = (error: unknown) => error instanceof DOMException && error.name === 'AbortError';
const PROBE_DEFAULT_MS = 30000;

class TransportWatchdog {
	private state: WatchdogState = 'stopped';
	private timer: ReturnType<typeof setInterval> | ReturnType<typeof setTimeout> | null = null;
	private opts: WatchdogOptions | null = null;
	private primary: EffectiveCallTransport = 'wabidb';
	private current: EffectiveCallTransport = 'wabidb';
	private transitionListeners: ((s: WatchdogState, t: EffectiveCallTransport) => void)[] = [];

	get status(): WatchdogState {
		return this.state;
	}

	get riding(): EffectiveCallTransport {
		return this.current;
	}

	onTransition(cb: (s: WatchdogState, t: EffectiveCallTransport) => void): void {
		this.transitionListeners.push(cb);
	}

	private emit(s: WatchdogState): void {
		this.state = s;
		for (const cb of this.transitionListeners) {
			try { cb(s, this.current); } catch { /* listener errors never kill the watchdog */ }
		}
	}

	private chain(opts: WatchdogOptions): EffectiveCallTransport[] {
		const chain = chainForMode(opts.mode);
		return opts.allowP2pDemotion === true ? chain : chain.filter((transport) => transport !== 'p2p');
	}

	start(opts: WatchdogOptions): void {
		this.stop();
		this.opts = opts;
		const chain = this.chain(opts);
		// Preserve the current transport as primary when a strict chain becomes
		// empty (e.g. p2p-only passed accidentally without explicit opt-in).
		this.primary = chain[0] ?? opts.active;
		this.current = opts.active;
		this.emit('monitoring');
		callTransportState.update((st) => ({ ...st, checkedAt: Date.now() }));
	}

	stop(): void {
		if (this.timer !== null) {
			clearInterval(this.timer);
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.opts = null;
		this.emit('stopped');
	}

	/**
	 * Called by the relay layer the moment the transport drops. Runs the
	 * grace/reconnect probe; demotes if the transport does not come back.
	 */
	handleDisconnect(): void {
		const opts = this.opts;
		if (!opts || this.state === 'stopped' || this.state === 'demoting' || this.state === 'demoted') {
			return;
		}
		this.emit('demoting');
		callTransportState.update((st) => ({
			...st,
			reason: `${this.current}_dropped_reconnecting`,
			checkedAt: Date.now()
		}));

		const graceMs = opts.graceMs ?? GRACE_DEFAULT_MS;
		if (this.timer !== null) clearInterval(this.timer);
		this.timer = setTimeout(() => void this.evaluateAfterGrace(), graceMs);
	}

	private async evaluateAfterGrace(): Promise<void> {
		const opts = this.opts;
		if (!opts || this.state !== 'demoting') return;

		// Did the underlying client's own retry heal it during grace?
		const recovered = await this.probe();
		if (this.opts !== opts) return;
		if (recovered) {
			this.emit('monitoring');
			callTransportState.update((st) => ({ ...st, reason: 'reconnected', checkedAt: Date.now() }));
			return;
		}

		// Still dead: demote to the next permitted link after the current one.
		// With none permitted (community voice: no P2P), rebuild the current
		// transport once instead of going silent.
		const chain = this.chain(opts);
		const idx = chain.indexOf(this.current);
		const next = idx >= 0 ? chain[idx + 1] : undefined;
		try {
			await opts.disconnectCurrent?.();
			if (this.opts !== opts) return;
			if (!next) {
				try {
					await opts.connect(this.current);
				} catch (error) {
					// The failed attempt's own cleanup may already have stopped
					// this watchdog, so report here, not after the opts check.
					if (!isAbort(error)) callOfflineNotice.set(RELAY_LOST_NOTICE);
					throw error;
				}
				if (this.opts !== opts) return;
				this.emit('monitoring');
				callTransportState.update((st) => ({ ...st, reason: 'reconnected', checkedAt: Date.now() }));
				return;
			}
			await opts.connect(next);
			if (this.opts !== opts) return;
			this.current = next;
			callTransportState.update((st) => ({
				...st,
				activeTransport: next,
				isFallback: true,
				reason: `demoted_to_${next}_after_${this.primary}_drop`,
				checkedAt: Date.now()
			}));
			this.emit('demoted');

			if (next !== this.primary && this.current === next) {
				const probeMs = opts.probeIntervalMs ?? PROBE_DEFAULT_MS;
				if (this.timer !== null) clearInterval(this.timer);
				this.timer = setInterval(() => void this.tryPromote(), probeMs);
			}
		} catch (error) {
			if (this.opts !== opts) return;
			console.error('[Watchdog] Demotion failed — no usable permitted transport:', error);
			callTransportState.update((st) => ({
				...st,
				reason: 'all_transports_lost',
				checkedAt: Date.now()
			}));
			// A cancelled recovery (socket gone, call left) belongs to its owner.
			if (!isAbort(error)) callOfflineNotice.set(RELAY_LOST_NOTICE);
			this.emit('stopped');
		}
	}

	private async tryPromote(): Promise<void> {
		const opts = this.opts;
		if (!opts || this.state !== 'demoted' || this.current === this.primary) return;
		try {
			if (opts.autoPromoteOk && !opts.autoPromoteOk()) return;
			this.emit('promoting');
			await opts.connect(this.primary);
			if (this.opts !== opts) return;
			this.current = this.primary;
			callTransportState.update((st) => ({
				...st,
				activeTransport: this.primary,
				isFallback: false,
				reason: 'promoted_to_primary',
				checkedAt: Date.now()
			}));
			this.emit('monitoring');
			if (this.timer !== null) clearInterval(this.timer);
			this.timer = null;
		} catch (error) {
			if (this.opts !== opts) return;
			this.emit('demoted');
			console.debug('[Watchdog] Promotion attempt failed:', error);
		}
	}

	/** Whether the call can go on over what it rides on, which is not always the first choice of the settings.
	 *  Missing evidence is unhealthy; the /ws control connection alone cannot establish readiness. */
	private async probe(): Promise<boolean> {
		const opts = this.opts;
		if (!opts) return false;
		return (globalThis as any).__wabidbProbePrimary?.(this.current) ?? false;
	}
}

export const transportWatchdog = new TransportWatchdog();
