<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { browser } from '$app/environment';
	import { _ } from '$lib/i18n';
	import { connectionState, type ConnectionState } from '$lib/socketConnectionState';
	import { callCornerClearance } from '$lib/callShell';

	import { badgeStatus, type BadgeStatus } from './connectionBadgeStatus';

	/** Finding 21: badge reflects Wabi socket health + browser network, not navigator.onLine alone. */
	let browserOnline = true;
	let workOffline = false;
	let socketState: ConnectionState = 'disconnected';
	let status: BadgeStatus = 'idle';
	let unsubSocket: (() => void) | null = null;

	function recompute() {
		// "Work offline" is chosen while there is no connection; it ends when one arrives.
		if (socketState === 'connected') workOffline = false;
		status = badgeStatus(socketState, browserOnline, workOffline);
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
	// The corner is shared with the call foot and the call dock (phones, and a stage that reaches
	// the window edge): the badge rises above them, so it never paints over Leave.
	$: callBarRise = $callCornerClearance;

	onMount(() => {
		if (!browser) return;
		browserOnline = navigator.onLine;
		unsubSocket = connectionState.subscribe((s) => {
			socketState = s;
			recompute();
		});
		window.addEventListener('online', onBrowserOnline);
		window.addEventListener('offline', onBrowserOffline);
		// Finding 32: named handler so destroy can remove it
		window.addEventListener('wabi:work-offline', onWorkOffline);
		recompute();
	});

	onDestroy(() => {
		if (!browser) return;
		unsubSocket?.();
		window.removeEventListener('online', onBrowserOnline);
		window.removeEventListener('offline', onBrowserOffline);
		window.removeEventListener('wabi:work-offline', onWorkOffline);
	});
</script>

<!-- Always here, so a screen reader hears the change and not a new region. -->
<div class="badge-region" role="status" aria-live="polite" data-connection={status} style:bottom={callBarRise > 0 ? `${callBarRise + 8}px` : undefined}>
	{#if trouble}
		<span class="badge" data-status={trouble}><span class="badge__dot" aria-hidden="true"></span>{labels[trouble]}</span>
	{/if}
</div>

<style>
	.badge-region {
		position: fixed;
		/* Clear of the footer band and the rail, and above what is docked there: it is only drawn in trouble. */
		right: calc(var(--w-rail-w, 44px) + 10px);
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
	}
	.badge {
		display: flex;
		align-items: center;
		gap: 8px;
		height: 24px;
		padding: 0 10px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--w-rs);
		background: var(--w-bg2);
		color: var(--w-text);
		font: var(--w-t-caption);
		user-select: none;
	}
	.badge__dot {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--w-warn);
	}
	.badge[data-status='unreachable'] .badge__dot {
		background: var(--w-danger);
	}
</style>
