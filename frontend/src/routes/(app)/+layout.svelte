<script lang="ts">
	import { isShowcaseMode } from '$lib/showcase/mode';
	import '../../styles/fonts.css';
	import '../../styles/styles.css';
	import '../../styles/character.css';
	import '../../styles/typography.css';
	import '../../styles/stream.css';
	import '../../styles/shell.css';
	import '../../styles/ink.css';
	import '../../styles/login-skin.css';
	import '../../styles/controls-kit.css';
	import '../../styles/stage-skin.css';
	import '../../styles/settings-skin.css';
	import '../../styles/modal-skin.css';
	import '../../styles/panels-skin.css';
	import '../../styles/desktop-shell.css';
	import DesktopTitlebar from '$lib/components/DesktopTitlebar.svelte';
	// Phase 4 boot optimization: katex/prism CSS moved next to their JS usage
	// in $lib/markdown.ts so they load with the lazy app chunk, not at login.
	import { onMount, onDestroy } from 'svelte';
	import SyncLoadingOverlay from '$lib/components/SyncLoadingOverlay.svelte';
	import { isTauriRuntime as isRunningInTauri } from '$lib/tauri-platform';
	import { initI18n, addDoorWords, _ } from '$lib/i18n';
	import enDoor from '$lib/i18n/door/en';
	import { isNeutralBrandingEnabled, injectNeutralBranding } from '$lib/components/loginHelpers';
	import { openWabiDB, getWabiDB } from '$lib/wabidb';
	import { drainOutboundQueue } from '$lib/wabidb/drain';

	import { afterNavigate } from '$app/navigation';
	import { page, updated } from '$app/stores';
	import { initRelaySelector } from '$lib/relaySelector';
	import { startupMark, startupMeasure } from '$lib/startupProfiler';
	import { initEmojis } from '$lib/emoji-store';
	import { watchInlineMotion } from '$lib/stickers/inlineMotion';
	import { watchMissingEmojiPictures } from '$lib/builtInEmoji';
	import LocalVisualEffectsHost from '$lib/effects/LocalVisualEffectsHost.svelte';
	import ConnectionBadge from '$lib/effects/ConnectionBadge.svelte';
	import DowntimeNotice from '$lib/components/DowntimeNotice.svelte';
	import { connected } from '$lib/socketConnectionState';
	import { startSocketErrorToasts } from '$lib/socketErrorToasts';
	import { toast } from '$lib/toast';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { startFailedScreenLoadNotice } from '$lib/failedScreenLoad';
	import { startInstallPromptCapture } from '$lib/pwa/installPrompt';
	import { whenPageIsQuiet } from '$lib/pwa/quietPage';
	import { askWorkerForNews, goOnAfterStop, pageVersion } from '$lib/pwa/offlineCopy';
	import { startMobileShell } from '$lib/pwa/mobileShell';
	import { startUploadKeeper } from '$lib/fileLinks/uploadKeeper';
	import {
		askForPlace,
		consumeWabiNavFromLocation,
		listenForServiceWorkerNavigation
	} from '$lib/pwa/deepLink';
	import { showPlaceInAddress } from '$lib/place';
	import type { Component } from 'svelte';
	import { get, writable, type Writable } from 'svelte/store';
	import { closePalette, palette, togglePalette } from '$lib/jumpPalette';
	import { bufferedPaletteKey, paletteKeyAction, type PendingPaletteKey } from '$lib/jumpIndex';
	import { workspaceViewSelect } from '$lib/workspaceViewBridge';

	initI18n();
	addDoorWords(enDoor);
	startSocketErrorToasts();
	// A screen loaded on demand that cannot be fetched used to fail without a word.
	startFailedScreenLoadNotice(() => toast(get(_)('main_layout.screen_load_failed'), { tone: 'error' }));

	// The document shell covers every URL, but only the workspace page owns
	// session/bootstrap readiness. Reveal standalone pages and route errors
	// after they mount, including navigation away from a pending workspace.
	afterNavigate(({ type }) => {
		if ($page.route.id !== '/(app)' || $page.error) {
			window.dispatchEvent(new CustomEvent('wabi:boot-hide', { detail: { failed: Boolean($page.error) } }));
		}
		// A link into the app that was followed inside it. The one it was opened with is read in onMount.
		const place = type === 'enter' ? null : consumeWabiNavFromLocation();
		if (place) askForPlace(place);
		if ($page.route.id === '/(app)') showPlaceInAddress();
	});

let relayInitTimer: ReturnType<typeof setTimeout> | null = null;
	let cleanupOutbox: (() => void) | null = null, gone = false;
let onlineHandler: (() => void) | null = null;
let cleanupInstallPrompt: (() => void) | null = null;
let cleanupUploadKeeper: (() => void) | null = null;
let cleanupInlineMotion: (() => void) | null = null;
let cleanupEmojiPictures: (() => void) | null = null;
let cleanupSwNav: (() => void) | null = null;
let cleanupMobileShell: (() => void) | null = null;
let cleanupSwUpdate: (() => void) | null = null;
/** What the notice is about: a new version, or that something in front of the server wants a sign-in. */
let pwaUpdateReady: '' | 'version' | 'sign_in' = '';
	/** What the notice is about. "Later" holds for that as long as this page is open. */
	let pwaNews = '';
	const pwaPutOff = new Set<string>();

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
		cleanupEmojiPictures = watchMissingEmojiPictures(document);
		cleanupInlineMotion = watchInlineMotion(document);
		if (isShowcaseMode()) { initEmojis(); return; }

		cleanupInstallPrompt = startInstallPromptCapture();
		cleanupMobileShell = startMobileShell();
		cleanupSwNav = listenForServiceWorkerNavigation(askForPlace);
		const pendingNav = consumeWabiNavFromLocation();
		if (pendingNav) askForPlace(pendingNav);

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
			let registrationForChecks: ServiceWorkerRegistration | null = null;
			const checkForUpdate = () => {
				if (document.visibilityState === 'visible' && navigator.onLine) {
					void registrationForChecks?.update().catch(() => {});
					// A complete new version waits until the worker before it has nothing to do any more, and
					// then says so by itself. A question now would only wake that one up again.
					if (!registrationForChecks?.waiting) askWorkerForNews();
				}
			};
			// Another version than this page is complete on the device, or the server has moved on so far
			// that this page no longer fits it.
			const onWorkerMessage = (event: MessageEvent) => {
				const news = event.data?.version ?? event.data?.type;
				// This page is the new version already; the worker before it had answered for its own.
				if (event.data?.type === 'wabi-version' && event.data.version === pageVersion() && pwaUpdateReady === 'version' && pwaNews !== 'wabi-too-old') pwaUpdateReady = '';
				if (pwaPutOff.has(news)) return;
				if (event.data?.type === 'wabi-too-old' || (event.data?.type === 'wabi-version' && event.data.version !== pageVersion())) {
					pwaUpdateReady = 'version';
					pwaNews = news;
				} else if (event.data?.type === 'wabi-sign-in-first' && !pwaUpdateReady) {
					pwaUpdateReady = 'sign_in';
					pwaNews = news;
				}
			};
			navigator.serviceWorker.addEventListener('message', onWorkerMessage);
			askWorkerForNews();
			window.addEventListener('focus', checkForUpdate);
			document.addEventListener('visibilitychange', checkForUpdate);
			cleanupSwUpdate = () => {
				navigator.serviceWorker.removeEventListener('message', onWorkerMessage);
				window.removeEventListener('focus', checkForUpdate);
				document.removeEventListener('visibilitychange', checkForUpdate);
			};
			const register = () => navigator.serviceWorker.register(`/sw.js?v=${__WABI_SW_VERSION__}`);
			void whenPageIsQuiet().then(() => {
				startupMark('layout:sw:register:start');
				return register();
			}).then((registration) => {
				goOnAfterStop(registration, () => register().then(async (next) => {
					if (next.active && !next.installing) await next.update();
					return next;
				}));
				console.log('✅ Service Worker registered:', registration);
				registrationForChecks = registration;
				// No question to the worker here: this is often the very moment a new version gets ready.
				void registration.update().catch(() => {});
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

		// Shared documents somebody closed before everything in them had gone out. Not before somebody is signed in: the
		// sign-in page has to be there quickly, and this brings a part of the app along.
		const waitForSignIn = connected.subscribe((on) => {
			if (on) void import('$lib/workspaces/waiting').then(({ installOutbox }) => { if (!gone && cleanupOutbox === waitForSignIn) { waitForSignIn(); cleanupOutbox = installOutbox(); } }, () => {});
		});
		cleanupOutbox = waitForSignIn;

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
		cleanupEmojiPictures?.();
		cleanupInlineMotion?.();
		gone = true;
		cleanupOutbox?.();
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
<div class="app-content-layer">
	<ConnectionBadge />
	<DowntimeNotice />

	<!-- Call UI (docked bar + center-stage shell) is mounted by MainLayout
	     via CallModal — the legacy fullscreen CallView overlay was removed
	     (2026-08-10) so calls no longer hog the entire screen. -->

	<SyncLoadingOverlay />

	{#if pwaUpdateReady}
		<div class="w-notice w-notice--info pwa-update" role="region" aria-label={$_('layout.update_aria')}>
			<Icon name="refresh" />
			<p class="w-notice__title">{$_(pwaUpdateReady === 'sign_in' ? 'layout.sign_in_first_title' : 'layout.update_title')}</p>
			<p class="w-notice__text">{$_(pwaUpdateReady === 'sign_in' ? 'layout.sign_in_first_text' : 'layout.update_text')}</p>
			<div class="w-notice__actions">
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-label={$_('layout.dismiss_aria')} on:click={() => { pwaPutOff.add(pwaNews); pwaUpdateReady = ''; }}>{$_('layout.later')}</button>
				<button type="button" class="w-btn w-btn--primary w-btn--sm" on:click={reloadUpdatedApp}>{$_('community_roles.reload')}</button>
			</div>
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
	.pwa-update {
		position: fixed;
		z-index: var(--z-floating-ui, 2250);
		top: calc(env(safe-area-inset-top, 0px) + 12px);
		left: 12px;
		right: 12px;
		max-width: 520px;
		margin: 0 auto;
		background: var(--w-bg2);
		border-color: var(--w-line-strong);
		box-shadow: var(--w-shadow);
	}
</style>
