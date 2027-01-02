<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { browser } from '$app/environment';
	import { _ } from '$lib/i18n';
	import { connectionState, type ConnectionState } from '$lib/socketConnectionState';
	import { callCornerClearance } from '$lib/callShell';
	import { activeServerUrl } from '$lib/serverUrl';
	import { awayForUpdate, clockTime, downtime } from '$lib/downtime';
	import { waitingMessages } from '$lib/unsentMessages';

	import { badgeIsLoud, badgeStatus, HICCUP_MS, isHomeAddress, type BadgeStatus } from './connectionBadgeStatus';

	/** Finding 21: badge reflects Wabi socket health + browser network, not navigator.onLine alone. */
	let browserOnline = true;
	let workOffline = false;
	let socketState: ConnectionState = 'disconnected';
	let status: BadgeStatus = 'idle';
	let unsubSocket: (() => void) | null = null;
	let unsubDowntime: (() => void) | null = null;
	/** The server said that it would be away now. This is no trouble, so it is said quietly. */
	let updating = false;
	/** Loud: the red line across the top and the red label. */
	let loud = false;
	let wasOnline = false;
	let lostAt = 0;
	let hiccup: ReturnType<typeof setTimeout> | undefined;

	function recompute() {
		// "Work offline" is chosen while there is no connection; it ends when one arrives.
		if (socketState === 'connected') workOffline = false;
		status = badgeStatus(socketState, browserOnline, workOffline);
		clearTimeout(hiccup);
		if (status === 'online' || status === 'idle') {
			wasOnline = status === 'online';
			lostAt = 0;
		} else if (!lostAt) {
			lostAt = performance.now();
		}
		const lostFor = lostAt ? performance.now() - lostAt : 0;
		updating = Boolean(lostAt) && status !== 'offline' && awayForUpdate();
		loud = !updating && badgeIsLoud(status, loud, wasOnline, lostFor);
		if (lostAt && wasOnline && !loud && !updating) hiccup = setTimeout(recompute, Math.max(50, HICCUP_MS - lostFor));
	}

	function onBrowserOnline() {
		browserOnline = true;
		recompute();
	}

	function onBrowserOffline() {
		browserOnline = false;
		recompute();
	}

	function onWorkOffline() {
		workOffline = true;
		recompute();
	}

	$: labels = {
		offline: $_('connection_badge.offline'),
		connecting: $_('connection_badge.connecting'),
		reconnecting: $_('connection_badge.reconnecting'),
		unreachable: $_('connection_badge.unreachable')
	} satisfies Record<Exclude<BadgeStatus, 'idle' | 'online'>, string>;

	// Connected is the normal state and your own name already shows it, so only trouble is said here.
	$: trouble = status === 'idle' || status === 'online' ? null : status;
	// Loud says it in one word first, then what is going on. What waits here is worth more than how Wabi is trying.
	$: says = !trouble ? [] : updating && $downtime ? [$_('downtime.badge', { values: { time: clockTime($downtime.backBy) } })] : loud && trouble !== 'offline' ? [labels.offline, labels[trouble]] : [labels[trouble]];
	$: words = ($waitingMessages ? [...says.slice(0, 1), $_('connection_badge.waiting', { values: { count: $waitingMessages } })] : says).join(' · ');
	// This device has a network and the server does not answer. Which of the two it is, Wabi can't know.
	$: why = loud && trouble !== 'offline' && isHomeAddress($activeServerUrl) ? $_('connection_badge.home_hint') : '';
	// The corner is shared with the call foot and the call dock (phones, and a stage that reaches
	// the window edge) and with a message box: the badge rises above them, so it never paints over
	// Leave, nor over what somebody types and the line that says who can read it.
	$: callBarRise = $callCornerClearance;

	onMount(() => {
		if (!browser) return;
		browserOnline = navigator.onLine;
		unsubSocket = connectionState.subscribe((s) => {
			socketState = s;
			recompute();
		});
		// It ends at the time the server named: from then on this is trouble like any other.
		unsubDowntime = downtime.subscribe(recompute);
		window.addEventListener('online', onBrowserOnline);
		window.addEventListener('offline', onBrowserOffline);
		// Finding 32: named handler so destroy can remove it
		window.addEventListener('wabi:work-offline', onWorkOffline);
		recompute();
	});

	onDestroy(() => {
		if (!browser) return;
		clearTimeout(hiccup);
		unsubSocket?.();
		unsubDowntime?.();
		window.removeEventListener('online', onBrowserOnline);
		window.removeEventListener('offline', onBrowserOffline);
		window.removeEventListener('wabi:work-offline', onWorkOffline);
	});
</script>

{#if loud}<div class="offline-line" aria-hidden="true"></div>{/if}
<!-- Always here, so a screen reader hears the change and not a new region. -->
<div class="badge-region" role="status" aria-live="polite" data-connection={status} style:bottom={callBarRise > 0 ? `${callBarRise + 8}px` : undefined}>
	{#if trouble}
		<span class="badge" class:badge--loud={loud} data-status={trouble}><span class="badge__dot" aria-hidden="true"></span>{words}{#if why}<span class="badge__why">{why}</span>{/if}</span>
	{/if}
</div>

<style>
	.badge-region {
		position: fixed;
		/* Clear of the footer band and the rails, and above what is docked there: it is only drawn in trouble. */
		right: calc(var(--w-rail-w, 44px) + var(--w-servers-right, 0px) + 10px);
		bottom: calc(var(--w-foot, 80px) + 10px);
		z-index: var(--z-lightbox, 2000);
		pointer-events: none;
	}
	/* On a phone: above the message box, which stands on the navigation. */
	@media (max-width: 768px) {
		.badge-region {
			right: 10px;
			bottom: calc(var(--mobile-nav-height, 56px) + var(--w-foot, 80px) + env(safe-area-inset-bottom, 0px) + 10px);
		}
		/* As wide as the message box: it stands clear of it, also when the line under the box takes three rows. */
		.badge-region:has(.badge__why) {
			bottom: calc(var(--mobile-nav-height, 56px) + var(--w-foot, 80px) + env(safe-area-inset-bottom, 0px) + 46px);
		}
	}
	.badge {
		display: flex;
		align-items: center;
		gap: 8px;
		height: 24px;
		padding: 0 10px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: calc(8px * var(--w-rs, 1));
		background: var(--w-bg2);
		color: var(--w-text);
		font: var(--w-t-caption);
		max-width: calc(100vw - 20px);
		overflow: hidden;
		white-space: nowrap;
		user-select: none;
	}
	/* Across the top, under the desktop app's title bar. It never takes a click. */
	.offline-line {
		position: fixed;
		top: calc(var(--desktop-titlebar-height, 0px) + env(safe-area-inset-top, 0px));
		left: 0;
		right: 0;
		height: 4px;
		z-index: var(--z-lightbox, 2000);
		background: var(--w-danger);
		pointer-events: none;
	}
	.badge--loud {
		height: 32px;
		padding: 0 14px;
		border-color: transparent;
		background: var(--w-danger);
		color: var(--w-on-danger, var(--w-bg));
		font: var(--w-t-label);
		box-shadow: var(--w-shadow);
	}
	.badge:has(.badge__why) {
		flex-wrap: wrap;
		height: auto;
		max-width: min(340px, calc(100vw - 20px));
		padding: 7px 14px;
		row-gap: 2px;
		white-space: normal;
	}
	.badge__why {
		flex: 1 0 100%;
		font: var(--w-t-small);
	}
	.badge__dot {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--w-warn);
	}
	.badge--loud .badge__dot {
		width: 8px;
		height: 8px;
		background: currentColor;
	}
	@media (forced-colors: active) {
		.offline-line {
			background: CanvasText;
		}
		.badge--loud {
			border-color: CanvasText;
		}
	}
</style>
