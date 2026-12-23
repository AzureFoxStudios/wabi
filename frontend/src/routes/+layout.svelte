<script lang="ts">
	import { isShowcaseMode } from '$lib/showcase/mode';
	import '../styles/fonts.css';
	import '../styles/styles.css';
	import '../styles/character.css';
	import '../styles/typography.css';
	import '../styles/stream.css';
	import '../styles/shell.css';
	import '../styles/login-skin.css';
	import '../styles/controls-kit.css';
	import '../styles/stage-skin.css';
	import '../styles/settings-skin.css';
	import '../styles/admin-skin.css';
	import '../styles/modal-skin.css';
	import '../styles/panels-skin.css';
	import '../styles/desktop-shell.css';
	import DesktopTitlebar from '$lib/components/DesktopTitlebar.svelte';
	// Phase 4 boot optimization: katex/prism CSS moved next to their JS usage
	// in $lib/markdown.ts so they load with the lazy app chunk, not at login.
	import { onMount, onDestroy } from 'svelte';
	import PureRefViewer from '$lib/components/PureRefViewer.svelte';
	import SyncLoadingOverlay from '$lib/components/SyncLoadingOverlay.svelte';
	import { isTauriRuntime as isRunningInTauri } from '$lib/tauri-platform';
	import { initI18n, _ } from '$lib/i18n';
	import { isNeutralBrandingEnabled, injectNeutralBranding } from '$lib/components/loginHelpers';
	import { openWabiDB, getWabiDB } from '$lib/wabidb';
	import { drainOutboundQueue } from '$lib/wabidb/drain';

	import { afterNavigate } from '$app/navigation';
	import { page, updated } from '$app/stores';
	import { initRelaySelector } from '$lib/relaySelector';
	import { startupMark, startupMeasure } from '$lib/startupProfiler';
	import { initEmojis } from '$lib/emoji-store';
	import AmbientBackground from '$lib/effects/AmbientBackground.svelte';
	import LocalVisualEffectsHost from '$lib/effects/LocalVisualEffectsHost.svelte';
	import ConnectionBadge from '$lib/effects/ConnectionBadge.svelte';
	import { startSocketErrorToasts, socketToasts, pushSocketToast } from '$lib/socketErrorToasts';
	import { startFailedScreenLoadNotice } from '$lib/failedScreenLoad';
	import { startInstallPromptCapture } from '$lib/pwa/installPrompt';
	import { startMobileShell } from '$lib/pwa/mobileShell';
	import { startUploadKeeper } from '$lib/fileLinks/uploadKeeper';
	import {
		applyWabiNavTarget,
		consumeWabiNavFromLocation,
		listenForServiceWorkerNavigation
	} from '$lib/pwa/deepLink';
	import type { Component } from 'svelte';
	import { get, writable, type Writable } from 'svelte/store';
	import { closePalette, palette, togglePalette } from '$lib/jumpPalette';
	import { bufferedPaletteKey, paletteKeyAction, type PendingPaletteKey } from '$lib/jumpIndex';
	import { workspaceViewSelect } from '$lib/workspaceViewBridge';

	initI18n();
	startSocketErrorToasts();
	// A screen loaded on demand that cannot be fetched used to fail without a word.
	startFailedScreenLoadNotice(() => pushSocketToast('screen-load', get(_)('main_layout.screen_load_failed')));

	// The document shell covers every URL, but only the workspace page owns
	// session/bootstrap readiness. Reveal standalone pages and route errors
	// after they mount, including navigation away from a pending workspace.
	afterNavigate(() => {
		if ($page.route.id !== '/' || $page.error) {
			window.dispatchEvent(new CustomEvent('wabi:boot-hide'));
		}
	});

let relayInitTimer: ReturnType<typeof setTimeout> | null = null;
let onlineHandler: (() => void) | null = null;
let cleanupInstallPrompt: (() => void) | null = null;
let cleanupUploadKeeper: (() => void) | null = null;
let cleanupSwNav: (() => void) | null = null;
let cleanupMobileShell: (() => void) | null = null;
let cleanupSwUpdate: (() => void) | null = null;
let pwaUpdateReady = false;

function reloadUpdatedApp(): void {
	window.location.reload();
}

function isLocalPreviewHost(): boolean {
	if (typeof window === 'undefined') return false;
	const { hostname } = window.location;
	if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') {
		return true;
	}
	if (/^10\.\d+\.\d+\.\d+$/.test(hostname) || /^192\.168\.\d+\.\d+$/.test(hostname)) {
		return true;
	}
	if (/^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(hostname)) {
		return true;
	}
	return hostname.endsWith('.localhost') || hostname.endsWith('.local');
}

	// Jump palette (Ctrl K, design contract §7.24): mounted once, here, and loaded lazily so standalone
	// pages and the sign-in screen never pull in the channel and people stores. It is preloaded once
	// the app shell has mounted, so the first Ctrl K opens it at once.
	let JumpPalette: Component<{ pendingKeys?: Writable<PendingPaletteKey[]> }> | null = null;
	let jumpPaletteLoad: Promise<void> | null = null;
	let jumpPalettePreload = false;

	function loadJumpPalette(): Promise<void> {
		jumpPaletteLoad ??= import('$lib/components/JumpPalette.svelte')
			.then((module) => {
				JumpPalette = module.default;
			})
			.catch((error) => {
				jumpPaletteLoad = null;
				console.warn('[Layout] Jump palette failed to load:', error);
				closePalette();
			});
		return jumpPaletteLoad;
	}

	$: if ($palette.open && !JumpPalette) void loadJumpPalette();
	$: if ($workspaceViewSelect && !jumpPalettePreload && typeof window !== 'undefined') {
		jumpPalettePreload = true;
		const preload = () => void loadJumpPalette();
		const idle = (window as Window & { requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
		if (idle) idle(preload, { timeout: 3000 });
		else window.setTimeout(preload, 1200);
	}

	/** Another visible modal dialog (Settings, a confirm): the palette does not open over it. */
	function otherModalOpen(): boolean {
		for (const element of document.querySelectorAll<HTMLElement>('[aria-modal="true"], dialog[open]')) {
			if (element.closest('[data-jump-palette]')) continue;
			if (element instanceof HTMLDialogElement && !isModalDialog(element)) continue;
			if (element.getClientRects().length > 0) return true;
		}
		return false;
	}

	/** `:modal` throws on older WebKit (Tauri webkit2gtk); an open dialog then counts as modal. */
	function isModalDialog(element: HTMLDialogElement): boolean {
		try {
			return element.matches(':modal');
		} catch {
			return true;
		}
	}

	/** macOS keeps Ctrl K for "delete to the end of the line" in text fields (⌘K is the palette). */
	const applePlatform =
		typeof navigator !== 'undefined' &&
		/mac|iphone|ipad|ipod/i.test(
			(navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || ''
		);

	/**
	 * Keys pressed while the palette is open but its field does not have focus yet (its code is
	 * still loading) or no longer has it. They are taken in the capture phase, so the composer
	 * never sees them (no sent draft, no lost letters), and the palette replays them in order.
	 */
	const pendingPaletteKeys = writable<PendingPaletteKey[]>([]);
	// A closed palette has nothing to replay (Ctrl K may close it again before its code arrives).
	$: if (!$palette.open && get(pendingPaletteKeys).length) pendingPaletteKeys.set([]);

	function bufferPaletteKey(event: KeyboardEvent): void {
		const state = get(palette);
		if (!state.open) return;
		const layer = document.querySelector('[data-jump-palette]');
		const focused = document.activeElement;
		const action = bufferedPaletteKey(event, { open: true, paletteHasFocus: Boolean(layer && focused && layer.contains(focused)) });
		if (!action) return;
		event.preventDefault();
		event.stopPropagation();
		if (action === 'close') {
			pendingPaletteKeys.set([]);
			closePalette();
			return;
		}
		pendingPaletteKeys.update((keys) => [...keys, { key: event.key, shiftKey: event.shiftKey }].slice(-64));
	}

	// Bubble phase on purpose: an editor that binds Ctrl K itself handles (or marks) it first.
	function handlePaletteShortcut(event: KeyboardEvent): void {
		const action = paletteKeyAction(event, {
			open: get(palette).open,
			appReady: Boolean(get(workspaceViewSelect)),
			modalOpen: otherModalOpen,
			mac: applePlatform
		});
		if (action !== 'toggle') return;
		event.preventDefault();
		togglePalette();
	}

	function scheduleNonCritical(task: () => void, timeout = 1500): void {
		if (typeof window === 'undefined') return;
		const ric = (window as Window & { requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
		if (ric) {
			ric(task, { timeout });
			return;
		}
		relayInitTimer = setTimeout(task, 0);
	}

	onMount(async () => {
		startupMark('layout:onMount:start');
		cleanupUploadKeeper = startUploadKeeper();
		if (isShowcaseMode()) { initEmojis(); return; }

		cleanupInstallPrompt = startInstallPromptCapture();
		cleanupMobileShell = startMobileShell();
		cleanupSwNav = listenForServiceWorkerNavigation((target) => applyWabiNavTarget(target));
		const pendingNav = consumeWabiNavFromLocation();
		if (pendingNav) {
			window.setTimeout(() => applyWabiNavTarget(pendingNav), 0);
		}

		// Re-assert brand from saved server without clobbering the early boot
		// snapshot (anti-flicker). injectNeutralBranding respects boot lock.
		// Phase 6 nit: static import — the mid-boot dynamic import blocked for
		// no reason (loginHelpers is in the eager graph either way).
		injectNeutralBranding(isNeutralBrandingEnabled());

		// The bundled emoji catalog is loaded on first use (picker / reaction
		// select) via ensureEmojisLoaded — not on every boot. Server custom
		// emotes still merge in over the socket.

		// Personal planning must not probe relays or replay community operations.
		// Community initialization happens on a fresh navigation back to the app.
		if (window.location.pathname.replace(/\/$/, '') === '/personal') {
			startupMark('layout:onMount:end');
			return;
		}

		// Register service worker for PWA support (browser/PWA only, not Tauri webview)
		if ('serviceWorker' in navigator && !isRunningInTauri() && isLocalPreviewHost()) {
			try {
				const localResetKey = 'wabi.local-preview-cache-reset.v2';
				const registrations = await navigator.serviceWorker.getRegistrations();
				await Promise.all(registrations.map((registration) => registration.unregister()));
				const cacheKeys =
					typeof window !== 'undefined' && 'caches' in window
						? await caches.keys()
						: [];
				await Promise.all(cacheKeys.map((key) => caches.delete(key)));
				if (
					(registrations.length > 0 || cacheKeys.length > 0) &&
					typeof window !== 'undefined' &&
					window.sessionStorage.getItem(localResetKey) !== '1'
				) {
					window.sessionStorage.setItem(localResetKey, '1');
					window.location.reload();
					return;
				}
			} catch (error) {
				console.warn('Failed to clear local preview service workers:', error);
			}
		} else if (import.meta.env.PROD && 'serviceWorker' in navigator && !isRunningInTauri()) {
			startupMark('layout:sw:register:start');
			let hadController = Boolean(navigator.serviceWorker.controller);
			let registrationForChecks: ServiceWorkerRegistration | null = null;
			const onControllerChange = () => {
				if (hadController) pwaUpdateReady = true;
				hadController = true;
			};
			const checkForUpdate = () => {
				if (document.visibilityState === 'visible' && navigator.onLine) {
					void registrationForChecks?.update().catch(() => {});
				}
			};
			navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
			window.addEventListener('focus', checkForUpdate);
			document.addEventListener('visibilitychange', checkForUpdate);
			cleanupSwUpdate = () => {
				navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
				window.removeEventListener('focus', checkForUpdate);
				document.removeEventListener('visibilitychange', checkForUpdate);
			};
			navigator.serviceWorker.register(`/sw.js?v=${__WABI_SW_VERSION__}`).then((registration) => {
				console.log('✅ Service Worker registered:', registration);
				registrationForChecks = registration;
				checkForUpdate();
				startupMark('layout:sw:register:end');
				startupMeasure('layout:sw:register', 'layout:sw:register:start', 'layout:sw:register:end');
			}).catch((error) => {
				console.error('❌ Service Worker registration failed:', error);
				startupMark('layout:sw:register:end');
				startupMeasure('layout:sw:register', 'layout:sw:register:start', 'layout:sw:register:end');
			});
		}

		// Initialize relay selector in idle time (can trigger network+latency probes).
		scheduleNonCritical(() => {
			startupMark('layout:relay:init:start');
			void initRelaySelector().finally(() => {
				startupMark('layout:relay:init:end');
				startupMeasure('layout:relay:init', 'layout:relay:init:start', 'layout:relay:init:end');
			});
		});

		// NOTE: Socket initialization is handled ONLY by +page.svelte
		// This prevents duplicate connections when both layout and page mount

		// Browser and Tauri share the supported outbound queue below. There is
		// no native chat-sidecar backend; never schedule legacy archive migration
		// or autosave from the previous account's messages.

		// Initialize WabiDB (client-side offline persistence)
		try {
			await openWabiDB();
			const wabiDB = getWabiDB();
			if (wabiDB) {
				wabiDB.retryFailed();
				onlineHandler = () => {
					const db = getWabiDB();
					if (db) { void db.retryFailed(); void drainOutboundQueue(); }
				};
				window.addEventListener('online', onlineHandler);
			}
		} catch (error) {
			console.warn('[Layout] WabiDB init failed:', error);
		}

		startupMark('layout:onMount:end');
		startupMeasure('layout:onMount', 'layout:onMount:start', 'layout:onMount:end');
	});

	onDestroy(() => {
		cleanupUploadKeeper?.();
		if (cleanupInstallPrompt) {
			cleanupInstallPrompt();
			cleanupInstallPrompt = null;
		}
		if (cleanupMobileShell) {
			cleanupMobileShell();
			cleanupMobileShell = null;
		}
		if (cleanupSwNav) {
			cleanupSwNav();
			cleanupSwNav = null;
		}
		if (cleanupSwUpdate) {
			cleanupSwUpdate();
			cleanupSwUpdate = null;
		}
		if (relayInitTimer) {
			clearTimeout(relayInitTimer);
			relayInitTimer = null;
		}
		if (onlineHandler) {
			window.removeEventListener('online', onlineHandler);
			onlineHandler = null;
		}
	});
</script>

<svelte:head>
	<meta name="description" content="{$_('layout.meta_desc')}" />
	<meta property="og:site_name" content="Wabi" />
	<meta property="og:type" content="website" />
	<meta property="og:title" content="{$_('layout.meta_title')}" />
	<meta property="og:description" content="{$_('layout.meta_desc')}" />
	<meta property="og:image" content="https://wabi.chat/screenshot-wide.png" />
	<meta property="og:image:alt" content="{$_('layout.meta_img_alt')}" />
	<meta name="twitter:card" content="summary_large_image" />
	<meta name="twitter:title" content="{$_('layout.meta_title')}" />
	<meta name="twitter:description" content="{$_('layout.meta_desc')}" />
	<meta name="twitter:image" content="https://wabi.chat/screenshot-wide.png" />
</svelte:head>

<svelte:window on:keydown={handlePaletteShortcut} on:keydown|capture={bufferPaletteKey} />

<DesktopTitlebar />
<AmbientBackground />
<div class="app-content-layer">
	<ConnectionBadge />

	<!-- Call UI (docked bar + center-stage shell) is mounted by MainLayout
	     via CallModal — the legacy fullscreen CallView overlay was removed
	     (2026-08-10) so calls no longer hog the entire screen. -->

	<PureRefViewer />

	<SyncLoadingOverlay />

	{#if pwaUpdateReady}
		<div class="pwa-update-banner" role="region" aria-label={$_('layout.update_aria')}>
			<div><strong>{$_('layout.update_title')}</strong><span>{$_('layout.update_text')}</span></div>
			<button type="button" on:click={reloadUpdatedApp}>{$_('community_roles.reload')}</button>
			<button type="button" class="pwa-update-later" aria-label={$_('layout.dismiss_aria')} on:click={() => (pwaUpdateReady = false)}>{$_('layout.later')}</button>
		</div>
	{/if}

	{#if $socketToasts.length}
		<div class="socket-toast-stack" role="status" aria-live="polite">
			{#each $socketToasts as t (t.id)}
				<div class="socket-toast">{t.message}</div>
			{/each}
		</div>
	{/if}

	<slot />
</div>

<!-- User-owned local effects live behind one root host. -->
<LocalVisualEffectsHost />

{#if JumpPalette}
	<svelte:component this={JumpPalette} pendingKeys={pendingPaletteKeys} />
{/if}

<style>
	/* Keep the ambient effect canvas painted behind all app UI.
	   The canvas is position:fixed; z-index:0, so this layer must sit
	   above it for effects to read as a background, not draw over content. */
	.app-content-layer {
		position: relative;
		z-index: 1;
	}
	.socket-toast-stack {
		position: fixed;
		right: 16px;
		bottom: 16px;
		z-index: 9999;
		display: flex;
		flex-direction: column;
		gap: 8px;
		max-width: min(360px, calc(100vw - 32px));
		pointer-events: none;
	}
	.socket-toast {
		background: rgba(15, 23, 42, 0.94);
		color: #f8fafc;
		border: 1px solid rgba(248, 113, 113, 0.45);
		border-radius: 10px;
		padding: 10px 14px;
		font-size: 13px;
		line-height: 1.35;
		box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
	}
	.pwa-update-banner {
		position: fixed;
		z-index: 10000;
		top: calc(env(safe-area-inset-top, 0px) + 12px);
		left: 12px;
		right: 12px;
		max-width: 520px;
		margin: 0 auto;
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 12px;
		border: 1px solid var(--border-subtle);
		border-radius: 14px;
		background: var(--surface-raised);
		color: var(--text-heading);
		box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
	}
	.pwa-update-banner div { display: grid; gap: 2px; min-width: 0; flex: 1; }
	.pwa-update-banner span { color: var(--text-secondary); font-size: 0.78rem; }
	.pwa-update-banner button { min-height: 44px; padding: 0 12px; border: 0; border-radius: 10px; background: var(--accent-primary-color); color: var(--text-on-accent); font: inherit; font-weight: 700; cursor: pointer; }
	.pwa-update-banner .pwa-update-later { background: transparent; color: var(--text-secondary); }
	@media (max-width: 480px) {
		.pwa-update-banner { align-items: stretch; flex-wrap: wrap; }
		.pwa-update-banner div { flex-basis: 100%; }
		.pwa-update-banner button { flex: 1; }
	}
</style>
