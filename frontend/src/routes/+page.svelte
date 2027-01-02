<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { canUseDesktopHosting, hostCommand, type HostStatus } from '$lib/desktopHosting';
	import { shouldOpenHosting } from '$lib/hosting/status';
	import { getConfiguredServerUrl, noServerYet, normalizeServerUrl } from '$lib/serverUrl';
	import { recoverStoppedTailcatConnection } from '$lib/tailcatConnection';
	import { doorOf, useDoor, type TunnelStatus } from '$lib/tunnelDoor';
	import { takeStaffReset } from '$lib/staffPasswordReset';
	import { isTauriRuntime } from '$lib/tauri-platform';
	import { fade } from 'svelte/transition';
	import { initSocket, disconnect, dmPanelSignal, retryDecryptLoadedDmMessages, currentUser, joinChannel, socket } from '$lib/socket';
	import { requestNotificationPermission } from '$lib/notifications';
	import Login from '$lib/components/Login.svelte';
	import AppLoading from '$lib/components/AppLoading.svelte';
	import { keepLineFree } from '$lib/pwa/quietPage';
	import { onceLineIsQuick } from '$lib/signingIn';
	import { connected } from '$lib/socketConnectionState';
	import ItRuns from '$lib/pwa/ItRuns.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import ConfirmDialog from '$lib/components/ConfirmDialog.svelte';
	import SharedInHost from '$lib/share/SharedInHost.svelte';
	import { dropAllShared } from '$lib/share/sharedInbox';
	import { showToast } from '$lib/toast';
	import { withRetries, withStyles } from '$lib/withRetries';
	import { followFileRules } from '$lib/fileLinks/uploadKeeper';
	import { layoutStore } from '$lib/layoutStore';
		import {
		clearAuthSession,
		clearStoredIdentity,
		getAuthToken,
		getGuestSessionId,
		guestStays,
		isTemporaryGuestSession,
		setTemporaryGuestSession,
		getStoredDbUserId,
		getStoredUsername,
		setAuthToken,
		setStoredUsername,
		onAuthSessionCleared,
		adoptIdentityFromToken,
		browserRemembersSignIn
	} from '$lib/authSession';
	import { endSignInOnServer, signOutWarningKey } from '$lib/endServerSignIn';
	import { authStore } from '$lib/authStore';
	import { getSetupStatus, getApiBase } from '$lib/api';
	import { initializeAccessibilitySettings } from '$lib/accessibility';
	import { startUiSize } from '$lib/uiSize';
	import { initializeAnimationPassSettings } from '$lib/animationPass';
	import { refreshCommunityRoster } from '$lib/communityRoster';
	import { startupMark, startupMeasure, startupScheduleReport } from '$lib/startupProfiler';
	import { _, currentLocale, loadAllMessages } from '$lib/i18n';
	import { brandName } from '$lib/branding';
	import { startDesktopHelperLifecycle, stopDesktopHelperService } from '$lib/desktopHelper';
	import { startFollowNotificationPoller } from '$lib/followNotifier';
	import { animationQuality } from '$lib/motion/animationQuality';
	import {
		getLocalWabiAccountKey,
		getSuggestedLocalWabiImportSourceAccount,
		hasHandledLocalWabiImportPrompt,
		markLocalWabiImportPromptHandled
	} from '$lib/localWabiAccounts';
	import {
		applyLocalWabiProfileImport,
		getLocalWabiProfileImportPreview
	} from '$lib/localWabiProfileImport';

	// Theme system
	import { initializeTheme, watchThemeChanges, syncThemeToLocalStorage } from '$lib/theme/initTheme';
	import { startTimedThemeModeScheduler } from '$lib/timedThemeMode';

	// Apply layout-affecting accessibility preferences before first render to avoid CLS.
	if (typeof window !== 'undefined') {
		initializeAccessibilitySettings();
		startUiSize();
		initializeAnimationPassSettings();
	}

	let loggedIn = false;
	/** Why the person is on the sign-in page when it was not their choice, or what their sign-out could not do: a text key. */
	let loginNoticeKey = '';
	let loginNotice = '';
	$: loginNotice = loginNoticeKey ? $_(loginNoticeKey) : '';
	let isInitialLoad = true;
	let isBootstrapping = true;

	let unsubscribeThemeWatcher: (() => void) | null = null;
	let unsubscribeLocalStorageSync: (() => void) | null = null;
	let unsubscribeLayoutStore: (() => void) | null = null;
	let unsubscribeAuthStore: (() => void) | null = null;
	let stopTimedThemeScheduler: (() => void) | null = null;
	let authResetInFlight = false;
	let bootShellDismissed = false;
	let stopDesktopHelperLifecycle: (() => void) | null = null;
	let stopFollowNotificationPoller: (() => void) | null = null;
	let showTempPasswordPrompt = false;
	/** When staff reset this member's password; told at each sign-in until they choose their own. */
	let staffResetAt: number | null = null;
	let accountSecurityOpenRequest = 0;
	let newlyRegistered = false;
	let pendingPostLoginProfileImportCheck = false;
	let showProfileImportPrompt = false;
	let profileImportPromptSourceKey = '';
	let profileImportPromptTargetKey = '';
	let profileImportPromptMessage = '';
	let perfToastVisible = false;
	const PERF_NOTE_SEEN = 'wabi_perf_note_seen';
	function closePerfNote() {
		perfToastVisible = false;
		try { localStorage.setItem(PERF_NOTE_SEEN, '1'); } catch { /* storage unavailable: it shows again next time */ }
	}

	// Phase 3 boot optimization: LayoutRouter (and the ~2.4 MB app world it
	// drags in) is loaded via dynamic import, taken only when a session exists
	// or login succeeds. The anonymous login path never downloads it.
	type LayoutRouterComponent = typeof import('$lib/components/LayoutRouter.svelte').default;
	let LayoutRouterCmp: LayoutRouterComponent | null = null;
	let layoutRouterPromise: Promise<unknown> | null = null;
	// Signing in and the app itself come first. The copy for offline use is several times as big.
	const lineIsFree = typeof window === 'undefined' ? () => {} : keepLineFree();
	// On a quick line it does not have to wait until somebody at the sign-in form has made up their mind.
	let stopJudging: (() => void) | undefined;
	$: if (!loggedIn && !isBootstrapping) stopJudging ??= onceLineIsQuick(lineIsFree);
	$: if (loggedIn) stopJudging?.();
	// Signed in, the messages come right after the connection. The files of the app may have been on the device.
	let lineTimer: ReturnType<typeof setTimeout> | undefined;
	$: if (loggedIn && LayoutRouterCmp && $connected) lineTimer ??= setTimeout(lineIsFree, 5000);
	onDestroy(() => { clearTimeout(lineTimer); stopJudging?.(); lineIsFree(); });
	let appTries = 0;

	/** The files of the app stayed away. Goes on by itself, less and less often, and at once when the connection is back. */
	function tryAppAgainLater() {
		const again = () => {
			clearTimeout(timer);
			window.removeEventListener('online', again);
			void ensureLayoutRouter();
		};
		const timer = setTimeout(again, Math.min(60_000, 5000 * 2 ** appTries++));
		window.addEventListener('online', again);
	}

	function ensureLayoutRouter(): Promise<unknown> {
		if (!layoutRouterPromise) {
			// Every file of the app at once, its styles too (src/app.html). Only then its code: many browsers
			// never ask again for a script whose import failed.
			layoutRouterPromise = withRetries(async () => { await window.__wabiFetchApp?.(); })
				// All at once: each of these waiting for the one before cost seconds on a slow line.
				.then(() => Promise.all([
					withRetries(() => withStyles(() => import('$lib/components/LayoutRouter.svelte'))),
					withRetries(() => import('$lib/prism').then((prismModule) => prismModule.ensurePrismGrammars())),
					withRetries(loadAllMessages)
				]))
				.then(([m]) => {
					LayoutRouterCmp = m.default;
					if (loginNoticeKey === 'app_page.bundle_failed') loginNoticeKey = '';
					return m;
				})
				.catch((err) => {
					// A module-eval crash anywhere in the app bundle used to
					// reject this promise silently — auth/socket had already
					// succeeded, so it masqueraded as "login broken" (Tim
					// 2026-09-02). Say so on the form and go on trying.
					console.error('[App] App bundle failed to load:', err);
					loginNoticeKey = 'app_page.bundle_failed';
					layoutRouterPromise = null;
					// This version may simply not work: then the next one has to get through.
					if (appTries >= 3) lineIsFree();
					tryAppAgainLater();
				});
		}
		return layoutRouterPromise;
	}

	function dismissDocumentBootShell(): void {
		if (bootShellDismissed || typeof window === 'undefined') return;
		bootShellDismissed = true;
		window.dispatchEvent(new CustomEvent('wabi:boot-hide'));
	}

	function scheduleNonCritical(task: () => void, timeout = 1500): void {
		if (typeof window === 'undefined') return;
		const ric = (window as Window & { requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
		if (ric) {
			ric(task, { timeout });
			return;
		}
		window.setTimeout(task, 0);
	}

	function seedCommunityRoster(): void {
		scheduleNonCritical(() => {
			void refreshCommunityRoster(getApiBase()).catch((error) => {
				console.warn('[App] Failed to refresh community entry points:', error);
			});
		}, 250);
	}

	function syncFollowNotificationPoller(nextLoggedIn: boolean): void {
		if (!nextLoggedIn) {
			stopFollowNotificationPoller?.();
			stopFollowNotificationPoller = null;
			return;
		}
		if (!stopFollowNotificationPoller) {
			stopFollowNotificationPoller = startFollowNotificationPoller();
		}
	}

	// --- Lifecycle ---
	// The owner changed how files open: links in this page are asked for again.
	onMount(() => followFileRules(socket));
	onMount(() => {
		let disposed = false;
		startupMark('page:onMount:start');
		startupMark('page:accessibility:ready');
		startupMeasure('page:accessibility:init', 'page:onMount:start', 'page:accessibility:ready');
		const handleKeyDown = (e: KeyboardEvent) => {
			if (e.ctrlKey && e.shiftKey && (e.key === 'O' || e.key === 'o')) {
				e.preventDefault();
				handleLogout();
			}
		};

		(async () => {
			// A previous desktop tunnel may have died with the app. Recover its
			// address before any account-scoped bootstrap can contact the old port.
			if (isTauriRuntime()) {
				const recovered = await recoverStoppedTailcatConnection(async () => {
					const { invoke } = await import('@tauri-apps/api/core');
					const status = await invoke<TunnelStatus>('tailcat_status');
					// Also when the app's native part was slow to answer at the start.
					useDoor(doorOf(status));
					return status;
				});
				if (recovered) { window.location.reload(); return; }
			}
			if (await canUseDesktopHosting()) {
				const configured = getConfiguredServerUrl();
				try {
					const host = await hostCommand<HostStatus>('host_status');
					if (shouldOpenHosting(configured, host)) { await goto('/host', { replaceState: true }); return; }
				} catch {
					if (!configured) { await goto('/host', { replaceState: true }); return; }
				}
			}
			startupMark('page:bootstrap:start');
			isInitialLoad = true;
			startupMark('page:ui:unblocked');
			startupMeasure('page:to-ui-unblocked', 'page:onMount:start', 'page:ui:unblocked');

			const notificationsEnabled = localStorage.getItem('notificationsEnabled') !== 'false';
			// An iPhone browser tab and many in-app browsers have no `Notification`.
			if (notificationsEnabled && 'Notification' in window && Notification.permission === 'default') {
				scheduleNonCritical(() => {
					requestNotificationPermission().catch(() => {
						// No-op: permission prompts are best-effort.
					});
				});
			}

			// One-time performance toast when weak GPU was auto-detected
			if (!$animationQuality.userOverride && $animationQuality.cssOnly && !localStorage.getItem(PERF_NOTE_SEEN)) {
				scheduleNonCritical(() => {
					if (!disposed) {
						perfToastVisible = true;
					}
				}, 2000);
			}

			unsubscribeLayoutStore = layoutStore.subscribe(state => {
				if (state.isMobile) {
					layoutStore.resetPanelsOnDesktop();
				}
			});
			unsubscribeAuthStore = authStore.subscribe((state) => {
				const errorType = state.error?.type;
				if (!state.isAuthError || !errorType) return;
				if (errorType !== 'session_expired' && errorType !== 'invalid_token' && errorType !== 'guest_ended') return;
				if (authResetInFlight) return;

				authResetInFlight = true;
				loggedIn = false;
				disconnect();
				syncFollowNotificationPoller(false);
				void stopDesktopHelperService(true);
				clearAuthSession();
				clearStoredIdentity();
				if (errorType === 'guest_ended') {
					localStorage.removeItem('wabi_has_logged_in');
					loginNoticeKey = 'login.guest_visit_ended';
				}

				pendingPostLoginProfileImportCheck = false;
				showProfileImportPrompt = false;
				profileImportPromptSourceKey = '';
				profileImportPromptTargetKey = '';
				profileImportPromptMessage = '';
				authStore.clearAuthError();
				authResetInFlight = false;
			});

			// The Authority deletes temporary guest accounts after their final socket disconnects.
			// A reload therefore needs a fresh guest join, not the previous visit's token, unless the
			// server is giving guests notice: it keeps them until then and admits no new ones.
			if (isTemporaryGuestSession() && !guestStays()) {
				clearAuthSession();
				clearStoredIdentity();
				localStorage.removeItem('wabi_has_logged_in');
			}
			adoptIdentityFromToken();
			const savedUsername = getStoredUsername();
			const savedToken = noServerYet() ? null : getAuthToken();
			const savedGuestSessionId = getGuestSessionId();
			const hasSession = Boolean(savedToken || savedGuestSessionId);
			const hasLoggedInBefore = localStorage.getItem('wabi_has_logged_in') === 'true';

			// Server is the source of truth for first-user / no-owner state, but we
			// no longer BLOCK first paint on that roundtrip — awaiting it delayed
			// every boot (login page included) by a full API RTT behind the boot
			// shell. Decide locally from client hints now, then let the server
			// correct us when its response lands: a fresh/DB-reset server still
			// forces the registration wizard over any stale localStorage.
			const enterSetupWizard = () => {
				const bootStatus = document.getElementById('wabi-boot-status');
				if (bootStatus) bootStatus.textContent = $_('app_page.setting_up');
				localStorage.removeItem('wabi_has_logged_in');
				disconnect();
				loggedIn = false;
				syncFollowNotificationPoller(false);
				clearAuthSession();
				clearStoredIdentity();
			};

			void getSetupStatus()
				.then((status) => {
					if (disposed) return;
					if (status?.setupRequired) {
						// This is the important part: server wins over localStorage.
						enterSetupWizard();
					}
				})
				.catch(() => {
					// Can't reach the server yet; client hints stand.
				});

			if (savedUsername && hasSession) {
				seedCommunityRoster();
				// Overlap the app-bundle download with the socket connect.
				void ensureLayoutRouter();
				startupMark('page:socket:init:start');
				initSocket(savedUsername, savedToken || undefined);
				startupMark('page:socket:init:end');
				startupMeasure('page:socket:init:call', 'page:socket:init:start', 'page:socket:init:end');
				loggedIn = true;
				staffResetAt = takeStaffReset(getConfiguredServerUrl(), getStoredDbUserId());
				syncFollowNotificationPoller(true);
				// A restored session must also (re)register push, not just an
				// explicit login: the browser subscription outlives sessions, so
				// this is what rebinds it to whoever is signed in now. Without it,
				// an account switch followed by a plain reload keeps delivering
				// the previous account's pushes into this browser.
				if (savedToken) {
					void import('$lib/pwa/pushClient')
						.then((m) => m.autoSubscribePush())
						.catch(() => undefined);
				}
				// Initialize E2E in background so it doesn't block initial render and socket startup.
				// DM-strip 2026-06-16: initE2E + retryDecryptLoadedDmMessages removed. E2E
				// encryption was a DM-only concern; without DMs there's nothing to
				// encrypt. The startup marks are kept as no-ops so the rest of the
				// startup profiler instrumentation isn't affected.
				const dbUserId = getStoredDbUserId();
				if (dbUserId) {
					startupMark('page:e2e:init:start');
					startupMark('page:e2e:init:end');
					startupMeasure('page:e2e:init', 'page:e2e:init:start', 'page:e2e:init:end');
				}
			} else if (noServerYet()) {
				// The app before anybody has picked a server: the sign-in page asks for one. A sign-in and
				// drafts kept from before stay as they are.
				loggedIn = false;
				syncFollowNotificationPoller(false);
			} else if (hasLoggedInBefore && !browserRemembersSignIn()) {
				// Returning user but offline — enter reconnect mode.
				// Don't show login. Stay in boot shell with retry.
				window.dispatchEvent(new CustomEvent('wabi:boot-reconnect'));

				let reconnectAttempts = 0;
				const maxReconnectAttempts = 10;
				const probeReconnect = () => {
					// The sign-in form is on screen meanwhile. Once the person has signed in there, a
					// second connection from here would replace theirs and empty the member list: this
					// happened on every newly added server, where a token suddenly appears.
					if (disposed || loggedIn) {
						clearInterval(reconnectTimer);
						return;
					}
					reconnectAttempts++;
					const token = getAuthToken();
					if (token) {
						fetch(`${getApiBase()}/api/user/me`, {
							headers: { 'Authorization': `Bearer ${token}` },
							signal: AbortSignal.timeout(5000)
						}).then((res) => {
							if (res.ok && !disposed && !loggedIn) {
								clearInterval(reconnectTimer);
								void ensureLayoutRouter();
								loggedIn = true;
								initSocket(savedUsername, token);
								syncFollowNotificationPoller(true);
								dismissDocumentBootShell();
							}
						}).catch(() => {});
					}
					if (reconnectAttempts >= maxReconnectAttempts) {
						clearInterval(reconnectTimer);
					}
				};
				let reconnectTimer = setInterval(probeReconnect, 3000);
				// Phase 6 nit: probe immediately instead of waiting a full 3 s
				// for the first interval tick.
				probeReconnect();

				const onReconnect = () => {
					clearInterval(reconnectTimer);
					void ensureLayoutRouter();
					loggedIn = true;
					isBootstrapping = false;
					dismissDocumentBootShell();
				};
				window.addEventListener('wabi:work-offline', onReconnect, { once: true });

				// Not used until destroy, but store for cleanup.
				// No additional cleanup needed since we use 'once: true'.
			} else {
				// Prevent stale username-only local state from skipping login.
				loggedIn = false;
				syncFollowNotificationPoller(false);
				clearAuthSession();
				clearStoredIdentity();
			}

			// Local session decision is made — the boot rail can advance. The
			// server only corrects it (getSetupStatus above), so this is not a
			// blocking roundtrip. The shell's gate listener ignores this while
			// reconnect mode is active.
			window.dispatchEvent(new CustomEvent('wabi:boot-gate', { detail: { gate: 'session' } }));

			const isRegistered = !!savedToken || !!getStoredDbUserId();
			// Theme fetch can hit network; don't block startup path.
			startupMark('page:theme:init:start');
			void initializeTheme(isRegistered).finally(() => {
				startupMark('page:theme:init:end');
				startupMeasure('page:theme:init', 'page:theme:init:start', 'page:theme:init:end');
			});
			if (disposed) return;

			unsubscribeThemeWatcher = watchThemeChanges();
			stopTimedThemeScheduler = startTimedThemeModeScheduler();
			if (!isRegistered) {
				unsubscribeLocalStorageSync = syncThemeToLocalStorage();
			}
			startupMark('page:bootstrap:end');
			startupMeasure('page:bootstrap', 'page:bootstrap:start', 'page:bootstrap:end');
			startupMeasure('page:total-to-bootstrap', 'page:onMount:start', 'page:bootstrap:end');
			startupScheduleReport('initial-load', 400);
			// Legacy helper registration does not start a worker. Volunteer boosters
				// now start only after per-server consent in Settings → Server.
			// Hold the boot shell until the app module can actually render — but
			// ONLY on the session path. An anonymous visitor must never download
			// LayoutRouter (that's the whole point of this phase); Login renders
			// immediately for them.
			if (savedUsername && hasSession) {
				startupMark('page:layout-module:await:start');
				try {
					await Promise.race([
						ensureLayoutRouter(),
						new Promise((resolve) => setTimeout(resolve, 10_000)) // never trap the user on the boot shell
					]);
				} finally {
					startupMark('page:layout-module:await:end');
					startupMeasure('page:layout-module', 'page:layout-module:await:start', 'page:layout-module:await:end');
				}
				// The workspace module is ready to render — advance the rail.
				window.dispatchEvent(new CustomEvent('wabi:boot-gate', { detail: { gate: 'workspace' } }));
			}
			isBootstrapping = false;
			dismissDocumentBootShell();
			isInitialLoad = false;
		})().catch((error) => {
			// Whatever went wrong, the start screen must not stay for ever.
			console.error('[Startup] The page did not start as it should:', error);
			isBootstrapping = false;
			dismissDocumentBootShell();
			isInitialLoad = false;
		});

		window.addEventListener('keydown', handleKeyDown);
		// Another tab signed this sign-in out: what is stored is gone, so this screen must go too.
		// Every sign-out of this tab's own sets loggedIn first.
		const stopWatchingSignOut = onAuthSessionCleared((server) => {
			if (!loggedIn || server !== normalizeServerUrl(getApiBase())) return;
			leaveApp();
			loginNoticeKey = 'app_page.signed_out_in_another_tab';
		});

		return () => {
			disposed = true;
			stopWatchingSignOut();
			window.removeEventListener('keydown', handleKeyDown);
				unsubscribeThemeWatcher?.();
				unsubscribeLocalStorageSync?.();
				unsubscribeLayoutStore?.();
				unsubscribeAuthStore?.();
				stopTimedThemeScheduler?.();
				stopDesktopHelperLifecycle?.();
				stopFollowNotificationPoller?.();
			};
		});
	
	onDestroy(() => {
		disconnect();
		syncFollowNotificationPoller(false);
		void stopDesktopHelperService(true);
	});

	// --- Event Handlers & Logic ---
	$: if ($dmPanelSignal) {
		layoutStore.openDM($dmPanelSignal.channelId, $dmPanelSignal.otherUser);
		joinChannel($dmPanelSignal.channelId);
		dmPanelSignal.set(null);
	}

	$: if (pendingPostLoginProfileImportCheck && $currentUser?.dbUserId) {
		const targetKey = getLocalWabiAccountKey($currentUser);
		if (!targetKey) {
			pendingPostLoginProfileImportCheck = false;
		} else if (hasHandledLocalWabiImportPrompt(targetKey)) {
			pendingPostLoginProfileImportCheck = false;
		} else {
			const suggestedSource = getSuggestedLocalWabiImportSourceAccount(targetKey);
			const preview = suggestedSource
				? getLocalWabiProfileImportPreview(suggestedSource.key, $currentUser)
				: null;
			if (preview?.canImport) {
				profileImportPromptSourceKey = preview.source.key;
				profileImportPromptTargetKey = preview.targetKey;
				profileImportPromptMessage =
					$_('app_page.import_profile_1', { values: { source: preview.sourceLabel } }) + ' ' +
					$_('app_page.import_profile_2', { values: { brand: brandName } });
				showProfileImportPrompt = true;
			}
			pendingPostLoginProfileImportCheck = false;
		}
	}

	async function handleLogin(event: CustomEvent<{ username: string; token?: string; authMethod: 'guest' | 'registered'; newlyRegistered?: boolean; mustChangePassword?: boolean; staffPasswordResetAt?: number }>) {
		// Start the app-bundle download immediately — it overlaps socket
		// connect + theme init while Login stays visible and interactive.
		void ensureLayoutRouter();
		const { username, token, authMethod, mustChangePassword } = event.detail;
		staffResetAt = event.detail.staffPasswordResetAt ?? null;
		newlyRegistered = event.detail.newlyRegistered === true;
		loginNoticeKey = '';
		setTemporaryGuestSession(authMethod === 'guest');
		setStoredUsername(username);

		if (token) {
			setAuthToken(token);
		}

		seedCommunityRoster();
		initSocket(username, token);
		loggedIn = true;
		syncFollowNotificationPoller(true);

		const isRegistered = authMethod === 'registered';
		await initializeTheme(isRegistered);

		// Stop old watchers/syncers and start new ones if needed
		unsubscribeThemeWatcher?.();
		unsubscribeLocalStorageSync?.();
		stopTimedThemeScheduler?.();

		unsubscribeThemeWatcher = watchThemeChanges();
		stopTimedThemeScheduler = startTimedThemeModeScheduler();
		if (!isRegistered) {
			unsubscribeLocalStorageSync = syncThemeToLocalStorage();
		}

		// The notice about a staff reset says more, and leads to the same place.
		showTempPasswordPrompt = mustChangePassword === true && staffResetAt === null;
		pendingPostLoginProfileImportCheck = isRegistered;

		// Auto-subscribe to push notifications after login (best-effort)
		if (isRegistered) {
			void import('$lib/pwa/pushClient').then((m) => m.autoSubscribePush()).catch(() => undefined);
		}
	}

	function openAccountSecurityFromTempPasswordPrompt() {
		showTempPasswordPrompt = false;
		staffResetAt = null;
		accountSecurityOpenRequest += 1;
	}

	/** Back to the sign-in page. The caller has dealt with what is stored. */
	function leaveApp() {
		disconnect();
		syncFollowNotificationPoller(false);
		void stopDesktopHelperService(true);
		loggedIn = false;
		showTempPasswordPrompt = false;
		staffResetAt = null;
		pendingPostLoginProfileImportCheck = false;
		showProfileImportPrompt = false;
		profileImportPromptSourceKey = '';
		profileImportPromptTargetKey = '';
		profileImportPromptMessage = '';
	}

	function handleLogout() {
		// End the sign-in on the server too, with its other tabs and its push
		// devices. Server and token are captured before this browser forgets them;
		// the screen signs out at once and never waits for the answer.
		const guest = isTemporaryGuestSession();
		loginNoticeKey = '';
		void endSignInOnServer(getApiBase(), getAuthToken()).then((result) => {
			const warning = signOutWarningKey(result, guest);
			if (!warning) return;
			if (loggedIn) showToast($_(warning), 'warning', 15_000);
			else loginNoticeKey = warning;
		});

		leaveApp();
		clearAuthSession();
		clearStoredIdentity();
		if (!browserRemembersSignIn()) localStorage.removeItem('wabi_has_logged_in');
		// What another app shared and nobody sent goes with the person who signs out.
		void dropAllShared(normalizeServerUrl(getApiBase()) ?? getApiBase()).catch(() => {});
		// Finding 5: drop SW media cache so uploads don't outlive the session
		if (typeof caches !== 'undefined') {
			void caches.keys().then((keys) =>
				Promise.all(
					keys
						.filter((k) => k === 'media-cache-v1' || k === 'media-cache-v2' || k.startsWith('media-cache-'))
						.map((k) => caches.delete(k))
				)
			).catch(() => {});
		}
	}

	async function confirmProfileImportPrompt(): Promise<void> {
		const targetKey = profileImportPromptTargetKey;
		const sourceKey = profileImportPromptSourceKey;
		showProfileImportPrompt = false;
		profileImportPromptSourceKey = '';
		profileImportPromptTargetKey = '';
		profileImportPromptMessage = '';
		markLocalWabiImportPromptHandled(targetKey);
		const result = await applyLocalWabiProfileImport(sourceKey);
		if (!result.success) {
			showToast(result.errors.join(' ') || $_('app_page.import_failed'), 'error');
			return;
		}
		const importedSummary = result.importedFields.join($_('app_page.join_and'));
		showToast($_('app_page.imported', { values: { fields: importedSummary } }), 'info');
	}

	function cancelProfileImportPrompt(): void {
		markLocalWabiImportPromptHandled(profileImportPromptTargetKey);
		showProfileImportPrompt = false;
		profileImportPromptSourceKey = '';
		profileImportPromptTargetKey = '';
		profileImportPromptMessage = '';
	}
</script>

{#if !isBootstrapping}
	<SharedInHost {loggedIn} />
	<!-- Performance auto-detect toast -->
	{#if perfToastVisible && loggedIn}
		<div class="perf-toast">
			<Notice
				tone="info"
				title={$_('app_page.perf_title')}
				text={$_('app_page.perf_desc')}
				retryLabel={$_('app_page.perf_settings_path')}
				onretry={() => { closePerfNote(); window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: 'accessibility' } })); }}
				dismissLabel={$_('common.dismiss')}
				ondismiss={closePerfNote}
			/>
		</div>
	{/if}
	{#if loggedIn && !LayoutRouterCmp}
		<AppLoading notice={loginNotice} />
	{:else if !loggedIn}
		{#if isInitialLoad}
			<Login on:login={handleLogin} notice={loginNotice} />
			<ItRuns />
		{:else}
			<div transition:fade={{ duration: 300 }}>
				<Login on:login={handleLogin} notice={loginNotice} />
				<ItRuns />
			</div>
		{/if}
	{:else}
		{#if isInitialLoad}
			<svelte:component this={LayoutRouterCmp} accountSecurityOpenRequest={accountSecurityOpenRequest} {newlyRegistered} on:logout={handleLogout} />
			<ItRuns />
		{:else}
			<div transition:fade={{ duration: 300 }}>
				<svelte:component this={LayoutRouterCmp} accountSecurityOpenRequest={accountSecurityOpenRequest} {newlyRegistered} on:logout={handleLogout} />
				<ItRuns />
			</div>
		{/if}
	{/if}
	{#if loggedIn}
		<ConfirmDialog
			isOpen={showTempPasswordPrompt}
			title={$_('app_page.temp_password_title')}
			message={$_('app_page.temp_password_message')}
			confirmText={$_('app_page.change_password')}
			cancelText={$_('app_page.later')}
			variant="warning"
			onConfirm={openAccountSecurityFromTempPasswordPrompt}
			onCancel={() => showTempPasswordPrompt = false}
		/>
		<ConfirmDialog
			isOpen={staffResetAt !== null}
			title={$_('app_page.staff_reset_title')}
			message={$_('app_page.staff_reset_message', { values: { date: new Date(staffResetAt ?? 0).toLocaleString($currentLocale ?? undefined, { dateStyle: 'long', timeStyle: 'short' }) } })}
			confirmText={$_('app_page.change_password')}
			cancelText={$_('app_page.later')}
			variant="warning"
			onConfirm={openAccountSecurityFromTempPasswordPrompt}
			onCancel={() => staffResetAt = null}
		/>
		<ConfirmDialog
			isOpen={showProfileImportPrompt}
			title={$_('app_page.import_title')}
			message={profileImportPromptMessage}
			confirmText={$_('app_page.import')}
			cancelText={$_('app_page.later')}
			variant="info"
			onConfirm={confirmProfileImportPrompt}
			onCancel={cancelProfileImportPrompt}
		/>
	{/if}
{/if}

<style>
	.perf-toast {
		position: fixed;
		bottom: 16px;
		left: 50%;
		z-index: var(--z-toast);
		width: min(440px, calc(100vw - 32px));
		border-radius: var(--radius-md);
		background: var(--w-bg2);
		box-shadow: var(--w-shadow);
		translate: -50% 0;
	}
</style>
