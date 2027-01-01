	<script lang="ts">
	import { takeRegisterRequest } from '$lib/guestClosing';
	import HostLink from './HostLink.svelte';
	import { createEventDispatcher, onDestroy, onMount } from 'svelte';
	import { get } from 'svelte/store';
	import { register, login, joinAsGuest, getLaunchPageConfig, getPublicAuthPolicy, getSetupStatus, saveAdminPolicy, type LaunchPageConfig } from '$lib/api';
	import type { AuthPolicy, ServerDefaultRetention } from '../../../../shared/adminPolicyContracts';
	import { clearAuthSession, setAuthToken, setPersistentAuthToken, setStoredDbUserId } from '$lib/authSession';
import { setRefreshToken } from '$lib/api/authRefresh';
		import { retryDecryptLoadedDmMessages } from '$lib/socket';
	import { _, getAvailableLocales, currentLocale, setAppLocale } from '$lib/i18n';
	import { getConfiguredServerUrl, getServerUrl, noServerYet, resolveServerUrl, serverOfPage } from '$lib/serverUrl';
	import { isCurrentTailcatProxy, restoreTailcatConnection } from '$lib/tailcatConnection';
	import { isTauriRuntime } from '$lib/tauri-platform';
	import { describeConnectionFailure, isNetworkFailure } from '$lib/connectionDiagnostics';
	import { accountMaker, lostAccountOfThisTab, lineIsQuick, noAnswer } from '$lib/signingIn';
	import { inkLogo } from '$lib/actions/inkLogo';
	import { brandConfig, brandName, isWabiLogo, selectBrandConfig, smallBrandLogo } from '$lib/branding';
	import { resolveServerAssetUrl } from '$lib/serverAssetUrl';
	import { currentSavedServer } from '$lib/savedServerStore';
	import LaunchPanel from '$lib/components/login/LaunchPanel.svelte';
	import OwnerRecovery from '$lib/components/login/OwnerRecovery.svelte';
	import LoginConnectionPrompt from '$lib/components/login/LoginConnectionPrompt.svelte';
	import { currentTheme } from '$lib/theme/themeStore';
	import { communityDisplayFont } from '$lib/theme/displayFonts';
	import { buildLaunchPageStyles, hasOperatorLaunchStyling, injectNeutralBranding } from '$lib/components/loginHelpers';
	import type { StarterChannel } from '$lib/api/auth';
	import { staffPasswordResetAt } from '$lib/staffPasswordReset';
	import Icon from '$lib/components/ui/Icon.svelte';
	// Styles: styles/login-skin.css (loaded by the root layout).

	const dispatch = createEventDispatcher<{
		login: { username: string; token?: string; authMethod: 'guest' | 'registered'; newlyRegistered?: boolean; mustChangePassword?: boolean; staffPasswordResetAt?: number };
	}>();

	/** Why the person is here, when it was not their choice (a guest visit the server ended). */
	export let notice = '';

	let authMode: 'login' | 'register' = 'login';
	/** The owner uses a recovery code instead of the password. */
	let recovering = false;
	let guestExpanded = false;
	let username = '';
	let guestName = '';
	let handle = '';
	let password = '';
	let passwordConfirm = '';
	let error = '';
	/** Where the notice shows: under the form that failed, or under the guest join. */
	let errorAt: 'form' | 'guest' = 'form';
	// Filled in after a request never reached the server, to say why.
	let connectionDetails = '';
	function explainConnectionFailure(err: unknown) {
		if (!isNetworkFailure(err)) return;
		void describeConnectionFailure(getServerUrl()).then((details) => { connectionDetails = details; });
	}
	/** An account asked for whose answer never came. */
	const lostAccount = lostAccountOfThisTab();
	/** What to say when a request failed: in the language of the page when nothing came back. */
	function failure(err: unknown, otherwise: string, silence = 'login.errors.no_answer'): string {
		if (noAnswer(err)) return t(silence);
		return err instanceof Error ? err.message : t(otherwise);
	}
	const pageTookMs = typeof performance === 'undefined' ? 0 : performance.now();
	function bringApp(): void {
		if (lineIsQuick(pageTookMs)) window.__wabiFetchApp?.().catch(() => {});
	}
	let gone = false;
	onDestroy(() => { gone = true; });
	/** Counts the servers asked on this page. An answer that comes after the next one was picked is dropped. */
	let asking = 0;
	/** What the server says about itself: its look, who may join, whether nobody owns it yet. */
	function askServer(openOnRegister = false): void {
		const mine = ++asking;
		launchPageConfig = lookInPage();
		if (!launchPageConfig) void getLaunchPageConfig().then((config) => { if (mine === asking) launchPageConfig = config && withPicturesFrom(getServerUrl(), config); })
			.catch((err) => { console.warn('[Login] Failed to load launch page config:', err); });
		void askWhoMayJoin(openOnRegister, mine);
		void getSetupStatus().then((status) => { if (mine === asking && status.setupRequired) { wizardMode = true; authMode = 'register'; } });
	}
	/** Another server than the one this page came from: its pictures lie there. Wabi's own drawing is here already. */
	function withPicturesFrom(server: string, config: LaunchPageConfig): LaunchPageConfig {
		if (server === serverOfPage()) return config;
		const at = (picture: string | null | undefined) => resolveServerAssetUrl(server, picture);
		return { ...config, logoUrl: isWabiLogo(config.logoUrl) ? config.logoUrl : at(config.logoUrl) ?? '', backgroundImageUrl: at(config.backgroundImageUrl), heroImageUrl: at(config.heroImageUrl) };
	}
	/** Who may make an account here. Until the server has said, the page offers it: the server decides anyway. */
	async function askWhoMayJoin(openOnRegister: boolean, mine: number): Promise<void> {
		authPolicy = { ...UNTIL_TOLD };
		for (let wait = 3000; !gone; wait = Math.min(60_000, wait * 2)) {
			const policy = await getPublicAuthPolicy();
			if (gone || mine !== asking) return;
			if (policy) {
				authPolicy = policy;
				if (openOnRegister && policy.allowRegister) authMode = 'register';
				if (!policy.allowRegister && !wizardMode) authMode = 'login';
				return;
			}
			await new Promise((resolve) => setTimeout(resolve, wait));
			if (mine !== asking) return;
		}
	}
	let loading = false;
	let showConnectionPrompt = true;
	/** The server address to go back to when "Change server" is cancelled (null: nothing to go back to). */
	let promptReturnDomain: string | null = null;
	let privateTunnelActive = false;
	let serverDomain = '';
	// Staying signed in is what people expect; shared computers can untick it.
	let rememberMe = true;
	let showQR = false;
	let selectedLocale = 'en';
	let launchPageConfig: LaunchPageConfig | null = null;
	let wizardMode = false;
	let wizardStep: 1 | 2 = 1;
	let pendingOwnerLogin: { username: string; token: string } | null = null;
	let joinPolicy: 'open' | 'invite' | 'closed' = 'open';
	let allowGuests = false;
	/** How long rooms keep messages, for the starter rooms and those made later. */
	let keepMessages: ServerDefaultRetention = '24h';
	/** `plan`: no rooms yet; the set-up that opens next begins with a plan for them. */
	let starterTemplate: 'basic' | 'project' | 'community' | 'plan' | 'blank' = 'basic';
	let starterChannels: StarterChannel[] = [{ name: 'general', kind: 'text' }, { name: 'general', kind: 'voice' }];
	function chooseStarterTemplate(value: typeof starterTemplate): void {
		starterTemplate = value;
		starterChannels = ({
			basic: [{ name: 'general', kind: 'text' }, { name: 'general', kind: 'voice' }],
			project: [{ name: 'general', kind: 'text' }, { name: 'updates', kind: 'text' }, { name: 'planning', kind: 'text' }, { name: 'voice', kind: 'voice' }],
			community: [{ name: 'general', kind: 'text' }, { name: 'announcements', kind: 'text' }, { name: 'introductions', kind: 'text' }, { name: 'voice', kind: 'voice' }],
			plan: [],
			blank: []
		} satisfies Record<typeof starterTemplate, StarterChannel[]>)[value].map(channel => ({ ...channel }));
	}
	let showPassword = false;
	// Host-uploaded logos can 404 (e.g. uploads missing after a restore);
	// fall back to the bundled mark instead of rendering a broken image.
	let logoFailed = false;
	let lastHostLogoUrl = '';
	const UNTIL_TOLD: AuthPolicy = { mode: 'open', allowGuest: false, allowRegister: true, emailVerifyRequired: false };
	let authPolicy: AuthPolicy = { ...UNTIL_TOLD };

	$: selectedLocale = $currentLocale || 'en';
	$: neutralBranding = $currentSavedServer?.useNeutralBranding === true;
	$: fallbackBrand = selectBrandConfig(neutralBranding);
	// LaunchPanel is a marketing sibling. A host logo/banner is identity, not a story.
	$: showLaunchPanel = Boolean(
		!neutralBranding && launchPageConfig?.enabled &&
			(launchPageConfig.heroTitle ||
				launchPageConfig.headline ||
				(launchPageConfig.heroPrimaryCtaLabel && launchPageConfig.heroPrimaryCtaUrl) ||
				(launchPageConfig.highlights && launchPageConfig.highlights.length > 0) ||
				launchPageConfig.customCss)
	);
	$: activeLaunchPageConfig = showLaunchPanel ? launchPageConfig : null;
	$: hostBrandName = neutralBranding ? '' : launchPageConfig?.brandName || fallbackBrand.name || brandName;
	$: localeLabel = getAvailableLocales().find((locale) => locale.code === selectedLocale)?.label || selectedLocale;
	$: hostLogoUrl = neutralBranding ? fallbackBrand.logoSmallUrl : smallBrandLogo(launchPageConfig?.logoUrl) || fallbackBrand.logoSmallUrl;
	$: if (lastHostLogoUrl !== hostLogoUrl) {
		lastHostLogoUrl = hostLogoUrl;
		logoFailed = false;
	}
	$: displayLogoUrl = logoFailed ? brandConfig.logoSmallUrl : hostLogoUrl;
	$: invertHostLogo = /(?:^|\/)(?:wabi-logo(?:-small)?\.(?:webp|png)|icon\.png)(?:\?|$)/i.test(hostLogoUrl);
	$: atmosphereUrl = neutralBranding ? null : (launchPageConfig?.enabled !== false && launchPageConfig?.backgroundImageUrl) || null;
	$: operatorPalette = hasOperatorLaunchStyling(launchPageConfig, neutralBranding);
	$: launchStyles = launchPageConfig && operatorPalette && !neutralBranding
		? buildLaunchPageStyles({
				enabled: true,
				palette: {
					backgroundTop: launchPageConfig.palette?.backgroundTop || '',
					backgroundBottom: launchPageConfig.palette?.backgroundBottom || '',
					accent: launchPageConfig.palette?.accent || '',
					text: launchPageConfig.palette?.text || '',
					cardBackground: launchPageConfig.palette?.cardBackground || ''
				},
				backgroundImageUrl: atmosphereUrl || undefined,
				customCss: showLaunchPanel ? launchPageConfig.customCss || undefined : undefined
			})
		: { launchContainerStyle: '', launchCardStyle: '', launchCustomCss: '' };
	$: launchContainerStyle = launchStyles.launchContainerStyle;
	// The operator's title font reaches the login too (curated ids only; the theme's own type outranks it).
	$: communityFont = neutralBranding ? null : communityDisplayFont(launchPageConfig?.displayFont, $currentTheme?.character);
	$: loginTitleFont = communityFont ? ` --w-serif: ${communityFont}, 'Noto Serif Thai', serif;` : '';
	$: launchCardStyle = launchStyles.launchCardStyle;
	$: launchCustomCss = launchStyles.launchCustomCss;

	const t = (key: string): string => get(_)(key) as string;
	$: serverUrl = typeof window !== 'undefined' ? getServerUrl() : '';
	$: serverAddress = readableServerAddress(serverDomain || serverUrl);
	$: if (authMode === 'register' && !handleManuallyEdited) handle = username.replace(/\s+/g, '').toLowerCase();
	let handleManuallyEdited = false;

	function readableServerAddress(value: string): string {
		try {
			const url = new URL(value);
			return `${url.host}${url.pathname.replace(/\/$/, '')}`;
		} catch { return ''; }
	}

	function openServerPrompt(): void {
		promptReturnDomain = serverDomain;
		showConnectionPrompt = true;
	}

	function closeServerPrompt(applied: boolean): void {
		if (!applied && promptReturnDomain !== null) serverDomain = promptReturnDomain;
		promptReturnDomain = null;
		showConnectionPrompt = false;
		if (!applied) return;
		// Another server: its own look and rules, nothing of the one before.
		wizardMode = false; authMode = 'login';
		error = ''; connectionDetails = '';
		askServer();
	}

	/**
	 * What the page's own server wrote into it, when it has no launch story. Then nothing has to be
	 * asked. It says nothing about another server picked here.
	 */
	function lookInPage(): LaunchPageConfig | null {
		const brand = window.__WABI_SERVER_BRAND__;
		if (!brand || typeof brand !== 'object' || brand.launchEnabled !== false || serverOfPage() !== getServerUrl()) return null;
		return {
			enabled: false,
			brandName: brand.brandName || '',
			headline: '',
			subheadline: '',
			logoUrl: brand.logoUrl || '',
			backgroundImageUrl: null,
			customCss: null,
			heroImageUrl: null,
			heroTitle: null,
			heroBody: null,
			heroPrimaryCtaLabel: null,
			heroPrimaryCtaUrl: null,
			highlights: [],
			footerNote: null,
			palette: { backgroundTop: '', backgroundBottom: '', cardBackground: '', accent: brand.accent || '', text: '' }
		};
	}

	function switchAuthMode(newMode: 'login' | 'register') {
		authMode = newMode; error = ''; errorAt = 'form'; username = ''; guestName = ''; handle = ''; handleManuallyEdited = false; password = ''; passwordConfirm = '';
	}

	/** Both are filled in, so that one press signs in and the browser can keep the new password. */
	function recovered(name: string, newPassword: string) {
		recovering = false;
		notice = $_('owner_recovery.done');
		error = ''; username = name; password = newPassword;
	}

	async function leavePrivateTunnel(): Promise<void> {
		loading = true;
		error = '';
		errorAt = 'form';
		try {
			const { invoke } = await import('@tauri-apps/api/core');
			await invoke('tailcat_disconnect');
			if (!restoreTailcatConnection()) throw new Error($_('login.err_prev_server'));
			window.location.reload();
		} catch (err) {
			error = err instanceof Error ? err.message : $_('login.err_leave_tunnel');
			loading = false;
		}
	}

	async function handleGuestLogin() {
		if (!guestName.trim() || loading) return;
		loading = true;
		error = '';
		errorAt = 'guest';
		try {
			const result = await joinAsGuest(guestName.trim());
			clearAuthSession();
			setStoredDbUserId(null);
			setAuthToken(result.accessToken);
			dispatch('login', { username: result.user.username, token: result.accessToken, authMethod: 'guest' });
		} catch (cause) {
			error = failure(cause, 'login.err_guest_join', 'login.errors.no_answer_guest');
		} finally { loading = false; }
	}

	async function handleRegister() {
		error = ''; errorAt = 'form';
		if (username.length < 2) { error = t('login.errors.username_min'); return; }
		const cleanHandle = handle.replace(/^@/, '').toLowerCase();
		if (!/^[a-z][a-z0-9_]{1,31}$/.test(cleanHandle)) { error = t('login.errors.handle_invalid'); return; }
		if (password.length < 8) { error = t('login.errors.password_min'); return; }
		if (password !== passwordConfirm) { error = t('login.errors.password_mismatch'); return; }
		loading = true;
		try {
			const result = await accountMaker({
				register: () => register(username, password, cleanHandle, wizardMode ? starterChannels : undefined, wizardMode ? keepMessages : undefined),
				login: () => login(cleanHandle, password)
			}, lostAccount, `${getServerUrl()} ${cleanHandle}`);
			setAuthToken(result.accessToken);
			setRefreshToken(result.refreshToken);
			if (result.user.id) { setStoredDbUserId(result.user.id); /* DM-strip: removed initE2E + retryDecryptLoadedDmMessages */ }
			if (wizardMode) {
				// Owner account created — continue to the join-policy step before entering.
				pendingOwnerLogin = { username: result.user.username, token: result.accessToken };
				wizardStep = 2;
				// OwnerReminder.svelte opens the plan for them once the room is there.
				if (starterTemplate === 'plan') try { sessionStorage.setItem('wabi.planRooms', getServerUrl()); } catch { /* the set-up waits in Admin */ }
			}
			else dispatch('login', { username: result.user.username, token: result.accessToken, authMethod: 'registered', newlyRegistered: true });
		} catch (err) { error = failure(err, 'login.errors.registration_failed', 'login.errors.no_answer_account'); }
		finally { loading = false; }
	}

	async function completeWizardJoinPolicy() {
		if (!pendingOwnerLogin) return;
		loading = true; error = ''; errorAt = 'form';
		try {
			// Owner token is admin on a fresh server; persist the join choice so
			// it governs registration/guest access immediately.
			await saveAdminPolicy(pendingOwnerLogin.token, 'auth_policy', {
				mode: joinPolicy === 'invite' ? 'invite' : 'open',
				allowRegister: joinPolicy !== 'closed',
				allowGuest: allowGuests && joinPolicy !== 'invite',
				emailVerifyRequired: false
			});
			dispatch('login', { username: pendingOwnerLogin.username, token: pendingOwnerLogin.token, authMethod: 'registered' });
			pendingOwnerLogin = null;
		} catch (err) {
			error = err instanceof Error ? err.message : t('login.wizard.join_save_failed');
			// The owner account exists regardless; let them in even if the policy save failed.
			dispatch('login', { username: pendingOwnerLogin.username, token: pendingOwnerLogin.token, authMethod: 'registered' });
			pendingOwnerLogin = null;
		} finally { loading = false; }
	}

	async function handleLogin() {
		error = ''; errorAt = 'form'; connectionDetails = '';
		if (!username || !password) { error = t('login.errors.username_password_required'); return; }
		loading = true;
		try {
			const result = await login(username, password);
					setAuthToken(result.accessToken);
					setRefreshToken(result.refreshToken);
					setPersistentAuthToken(rememberMe ? result.accessToken : null);
			if (result.user.id) { setStoredDbUserId(result.user.id); /* DM-strip: removed initE2E + retryDecryptLoadedDmMessages */ }
			localStorage.setItem('wabi_has_logged_in', 'true');
			dispatch('login', { username: result.user.username, token: result.accessToken, authMethod: 'registered', mustChangePassword: result.mustChangePassword === true, staffPasswordResetAt: staffPasswordResetAt(result) });
		} catch (err) { error = failure(err, 'login.errors.login_failed'); explainConnectionFailure(err); }
		finally { loading = false; }
	}

	function focusOnMount(node: HTMLInputElement) {
		// Touch devices (Fold/phones): autofocus pops the keyboard on load and
		// fires scroll-into-view against a small viewport — user lands zoomed
		// and displaced. Only autofocus where a hardware keyboard exists.
		try {
			if (typeof window !== 'undefined' && window.matchMedia('(pointer: fine)').matches) node.focus();
		} catch { /* ignore */ }
		return {};
	}

	onMount(async () => {
		privateTunnelActive = isTauriRuntime() && isCurrentTailcatProxy();
		injectNeutralBranding();
		// The selected theme owns accents and ambient effects. Login must not
		// replace it with a random theme or leave root-level overrides behind.
		// A guest who chose "Create an account" when the server closed to guests lands on the form.
		const openOnRegister = takeRegisterRequest();
		const configured = getConfiguredServerUrl();
		const resolved = resolveServerUrl();
		showConnectionPrompt = !configured && (resolved.source === 'dev_tauri' || resolved.source === 'prod_tauri');
		serverDomain = configured || (showConnectionPrompt ? '' : resolved.url);
		// The app starts without a server. Nobody is asked anything before one is picked.
		if (!noServerYet()) askServer(openOnRegister);
	});
</script>

<svelte:head>
	<style>{launchCustomCss}</style>
</svelte:head>

{#snippet serverLine()}
	<p class="login-server-address">
		{#if serverAddress}<Icon name="server" size={14} /><span>{serverAddress}</span>{/if}
		<button type="button" class="login-change-server" on:click={openServerPrompt}>{$_('login.auth.change_server_button')}</button>
	</p>
{/snippet}

<div class="login-container" class:has-atmosphere={!!atmosphereUrl} data-login-brand={invertHostLogo ? 'wabi' : 'custom'} style={launchContainerStyle + loginTitleFont}>
	<div class="login-shell" class:has-launch={!!activeLaunchPageConfig}>
		{#if activeLaunchPageConfig}
			<LaunchPanel config={activeLaunchPageConfig} />
		{/if}

		<div class="login-box" class:login-box-default={!activeLaunchPageConfig} style={launchCardStyle}>
			<div class="login-brand-panel">
				<div class="login-brand-lockup">
					<img src={displayLogoUrl} alt="" class="login-logo" class:login-logo-compact={!activeLaunchPageConfig} class:login-logo-invert={invertHostLogo || logoFailed} use:inkLogo on:error={() => (logoFailed = true)} />
					{#if !activeLaunchPageConfig && hostBrandName}<span class="login-title">{hostBrandName}</span>{/if}
				</div>
				{#if activeLaunchPageConfig}
					<!-- The panel beside this already says the host's headline; only say here what it does not. -->
					{#if activeLaunchPageConfig.headline && activeLaunchPageConfig.heroTitle && activeLaunchPageConfig.heroTitle !== activeLaunchPageConfig.headline}
						<h2 class="launch-headline">{activeLaunchPageConfig.headline}</h2>
					{/if}
					{#if activeLaunchPageConfig.subheadline && activeLaunchPageConfig.heroBody && !activeLaunchPageConfig.heroBody.startsWith(activeLaunchPageConfig.subheadline)}
						<p class="launch-subheadline">{activeLaunchPageConfig.subheadline}</p>
					{/if}
				{:else}
					<div class="login-introduction">
						<p class="login-kicker">{$_('login.kicker')}</p>
						<h1>{$_('login.intro_title_1')}{' '}<br class="login-heading-break" />{$_('login.intro_title_2')}</h1>
						<p class="login-description">{$_('login.description')}</p>
						<ul class="login-capabilities" aria-label={$_('login.capabilities_label')}>
							<li><span aria-hidden="true">01</span> {$_('login.cap_1')}</li>
							<li><span aria-hidden="true">02</span> {$_('login.cap_2')}</li>
							<li><span aria-hidden="true">03</span> {$_('login.cap_3')}</li>
						</ul>
					</div>
				{/if}
			</div>

			<!-- Somebody types here: on a line that can carry both, the app behind this page starts to load. -->
			<div class="login-auth-panel" on:input|once={bringApp}>
				<HostLink />
				{#if privateTunnelActive}
					<button type="button" class="login-change-server" on:click={leavePrivateTunnel} disabled={loading}>{$_('login.leave_tunnel')}</button>
				{/if}
				{#if showConnectionPrompt}
					<LoginConnectionPrompt
						bind:serverDomain
						{loading}
						cancellable={promptReturnDomain !== null}
						on:applied={() => closeServerPrompt(true)}
						on:cancel={() => closeServerPrompt(false)}
					/>
				{:else}
					{#if wizardMode && wizardStep === 1}
						<div class="wizard">
							<h3>{$_('login.wizard.welcome')}</h3>
							<p class="wizard-subtitle">{$_('login.wizard.owner_subtitle')}</p>
							<!-- Picked in the app: whoever typed somebody else's new server by mistake gets out again. -->
							{#if serverOfPage() !== getServerUrl()}<div class="login-auth-heading">{@render serverLine()}</div>{/if}

							<form on:submit|preventDefault={handleRegister}>
								<label class="field-label">
									<span class="field-caption">{$_('settings.sections.display_name')}</span>
									<input class="w-field" type="text" bind:value={username} autocomplete="name" minlength="2" maxlength="32" required use:focusOnMount disabled={loading} />
								</label>
								<label class="field-label">
									<span class="field-caption">{$_('login.field_handle')}</span>
									<span class="w-field login-handle">
										<span class="handle-prefix" aria-hidden="true">@</span>
										<input type="text" bind:value={handle} on:input={() => { handleManuallyEdited = true; }} placeholder={$_('login.auth.handle_placeholder')} autocomplete="username" minlength="2" maxlength="32" required disabled={loading} />
									</span>
								</label>
								<label class="field-label">
									<span class="field-caption">{$_('login.auth.password_placeholder')}</span>
									<input class="w-field" type="password" bind:value={password} autocomplete="new-password" minlength="8" required disabled={loading} aria-describedby="login-owner-password-hint" />
									<span class="w-field-hint field-hint" id="login-owner-password-hint">{$_('login.password_hint')}</span>
								</label>
								<label class="field-label">
									<span class="field-caption">{$_('login.auth.confirm_password_placeholder')}</span>
									<input class="w-field" type="password" bind:value={passwordConfirm} autocomplete="new-password" minlength="8" required disabled={loading} />
								</label>
								<div class="starter-layout">
									<label for="starter-layout-preset">{$_('login.starter_channels')}</label>
									<select id="starter-layout-preset" class="w-field" value={starterTemplate} on:change={event => chooseStarterTemplate(event.currentTarget.value as typeof starterTemplate)} disabled={loading}>
										<option value="basic">{$_('login.tpl_basic')}</option>
										<option value="project">{$_('login.tpl_project')}</option>
										<option value="community">{$_('login.tpl_community')}</option>
										<option value="plan">{$_('login.tpl_plan')}</option>
										<option value="blank">{$_('login.tpl_blank')}</option>
									</select>
									<p>{$_(starterTemplate === 'plan' ? 'login.plan_note' : 'login.starter_note')}</p>
									{#each starterChannels as channel, index (index)}
										<div class="starter-room"><select class="w-field" bind:value={channel.kind} aria-label={$_('login.room_type_label')} disabled={loading}><option value="text">{$_('login.kind_text')}</option><option value="voice">{$_('sidebar.voice')}</option></select><input class="w-field" bind:value={channel.name} aria-label={$_('login.room_name_label')} maxlength="40" required disabled={loading} /><button type="button" class="w-ibtn" on:click={() => starterChannels = starterChannels.filter((_, item) => item !== index)} disabled={loading} aria-label={$_('login.remove_room', { values: { name: channel.name || index + 1 } })}><Icon name="x" size={16} /></button></div>
									{/each}
									{#if starterTemplate !== 'plan' && starterChannels.length < 12}<button type="button" class="w-btn w-btn--sm starter-add" on:click={() => starterChannels = [...starterChannels, { name: '', kind: 'text' }]} disabled={loading}>{$_('login.add_room')}</button>{/if}
									<label for="starter-keep">{$_('login.keep_messages')}</label>
									<select id="starter-keep" class="w-field" bind:value={keepMessages} disabled={loading} aria-describedby="starter-keep-hint">
										{#each ['live', '1h', '24h', '7d', '30d', 'forever'] as const as kept (kept)}<option value={kept}>{$_(`login.keep_${kept}`)}</option>{/each}
									</select>
									<p id="starter-keep-hint">{$_('login.keep_messages_hint')}</p>
								</div>
								<button type="submit" class="w-btn w-btn--primary w-btn--lg login-submit" aria-busy={loading} disabled={loading}>
									{loading ? $_('login.auth.creating_account') : $_('login.auth.create_account_button')}
								</button>
							</form>
							{#if error}
								<div class="w-notice error-message" role="alert"><Icon name="alert" size={16} /><p class="w-notice__title">{error}</p></div>
							{/if}

							<p class="wizard-note wizard-note-standalone">{$_('login.wizard.advanced_setup_note')}</p>
						</div>

					{:else if wizardMode && wizardStep === 2}
						<div class="wizard">
							<h3>{$_('login.wizard.join_title')}</h3>
							<p class="wizard-subtitle">{$_('login.wizard.join_subtitle')}</p>

							<div class="join-policy-options" role="radiogroup" aria-label={$_('login.wizard.join_title')}>
								<label class="join-option" class:selected={joinPolicy === 'open'}>
									<input type="radio" class="w-radio" name="join-policy" value="open" bind:group={joinPolicy} disabled={loading} />
									<span class="join-option-title">{$_('login.wizard.join_open_label')}</span>
									<span class="join-option-desc">{$_('login.wizard.join_open_desc')}</span>
								</label>
								<label class="join-option" class:selected={joinPolicy === 'invite'}>
									<input type="radio" class="w-radio" name="join-policy" value="invite" bind:group={joinPolicy} disabled={loading} />
									<span class="join-option-title">{$_('login.wizard.join_invite_label')}</span>
									<span class="join-option-desc">{$_('login.wizard.join_invite_desc')}</span>
								</label>
								<label class="join-option" class:selected={joinPolicy === 'closed'}>
									<input type="radio" class="w-radio" name="join-policy" value="closed" bind:group={joinPolicy} disabled={loading} />
									<span class="join-option-title">{$_('login.wizard.join_closed_label')}</span>
									<span class="join-option-desc">{$_('login.wizard.join_closed_desc')}</span>
								</label>
							</div>

							{#if joinPolicy !== 'invite'}<label class="join-guest-row">
								<input type="checkbox" class="w-check" bind:checked={allowGuests} disabled={loading} />
								<span>
									<span class="join-option-title">{$_('login.wizard.join_guest_label')}</span>
									<span class="join-option-desc">{$_('login.wizard.join_guest_desc')}</span>
								</span>
							</label>{/if}

							<button type="button" class="w-btn w-btn--primary w-btn--lg login-submit" aria-busy={loading} disabled={loading} on:click={completeWizardJoinPolicy}>
								{loading ? $_('login.wizard.finishing') : $_('login.wizard.finish')}
							</button>
							{#if error}
								<div class="w-notice error-message" role="alert"><Icon name="alert" size={16} /><p class="w-notice__title">{error}</p></div>
							{/if}

							<p class="wizard-note wizard-note-standalone">{$_('login.wizard.join_note')}</p>
						</div>

					{:else if recovering}
						<OwnerRecovery server={getServerUrl()} address={serverAddress} ondone={recovered} onback={() => { recovering = false; }} />
					{:else}
						<header class="login-auth-heading">
							<h2>{authMode === 'login' ? $_('login.welcome_back') : $_('login.find_place')}</h2>
							<p>{authMode === 'login' ? $_('login.sign_in_community') : $_('login.create_on_server')}</p>
							<!-- The server and the way to change it, together and above the fold at every width. -->
							{@render serverLine()}
						</header>

						{#if notice && !error}
							<div class="w-notice w-notice--info login-notice" role="status"><Icon name="info" size={16} /><p class="w-notice__title">{notice}</p></div>
						{/if}

						{#if authMode === 'login'}
							<form class="auth-form" on:submit|preventDefault={handleLogin}>
								<label class="field-label">
									<span class="field-caption">{$_('login.field_username')}</span>
									<input class="w-field" type="text" bind:value={username} autocomplete="username" autocapitalize="none" spellcheck="false" required use:focusOnMount disabled={loading} />
								</label>
								<label class="field-label password-field">
									<span class="field-caption">{$_('login.auth.password_placeholder')}</span>
									<span class="w-field login-password">
										<input type={showPassword ? 'text' : 'password'} bind:value={password} autocomplete="current-password" required disabled={loading} />
										<button type="button" class="w-ibtn w-ibtn--sm password-toggle" on:click={() => showPassword = !showPassword} aria-label={showPassword ? $_('login.auth.hide_password') : $_('login.auth.show_password')} aria-pressed={showPassword}>
											<Icon name={showPassword ? 'eyeOff' : 'eye'} size={16} />
										</button>
									</span>
								</label>
								<div class="field-row">
									<label class="w-choice remember-row">
										<input type="checkbox" class="w-check" bind:checked={rememberMe} disabled={loading} />
										<span>{$_('login.auth.remember_me')}</span>
									</label>
								</div>
								<button type="submit" class="w-btn w-btn--primary w-btn--lg login-submit" aria-busy={loading} disabled={loading}>
									{loading ? $_('login.auth.logging_in') : $_('login.auth.login_button')}
								</button>
							</form>
							{#if error && errorAt === 'form'}
								<div class="w-notice error-message" role="alert"><Icon name="alert" size={16} /><p class="w-notice__title">{error}</p></div>
							{/if}
							{#if connectionDetails && error && errorAt === 'form'}
								<details class="connection-details"><summary>Connection details</summary><pre>{connectionDetails}</pre></details>
							{/if}
							<p class="auth-alt-prompt">
								{#if authPolicy.allowRegister}
									{$_('login.auth.create_account_prompt')} <button type="button" class="auth-link" on:click={() => switchAuthMode('register')}>{$_('login.auth.create_account_link')}</button>
								{:else}
									{$_('login.registration_closed')}
								{/if}
							</p>
							<!-- The same on every server and for everybody: it says nothing about the owner or their codes. -->
							<p class="auth-alt-prompt owner-recovery-link"><button type="button" class="auth-link" disabled={loading} on:click={() => { recovering = true; error = ''; connectionDetails = ''; password = ''; }}>{$_('owner_recovery.link')}</button></p>
						{:else}
							<form class="auth-form" on:submit|preventDefault={handleRegister}>
								<label class="field-label">
									<span class="field-caption">{$_('settings.sections.display_name')}</span>
									<input class="w-field" type="text" bind:value={username} autocomplete="name" minlength="2" maxlength="32" required use:focusOnMount disabled={loading} />
								</label>
								<label class="field-label">
									<span class="field-caption">{$_('login.field_handle')}</span>
									<span class="w-field login-handle">
										<span class="handle-prefix" aria-hidden="true">@</span>
										<input type="text" bind:value={handle} on:input={() => { handleManuallyEdited = true; }} placeholder={$_('login.auth.handle_placeholder')} autocomplete="username" autocapitalize="none" spellcheck="false" minlength="2" maxlength="32" required disabled={loading} />
									</span>
								</label>
								<label class="field-label">
									<span class="field-caption">{$_('login.auth.password_placeholder')}</span>
									<input class="w-field" type="password" bind:value={password} autocomplete="new-password" minlength="8" required disabled={loading} aria-describedby="login-register-password-hint" />
									<span class="w-field-hint field-hint" id="login-register-password-hint">{$_('login.password_hint')}</span>
								</label>
								<label class="field-label">
									<span class="field-caption">{$_('login.auth.confirm_password_placeholder')}</span>
									<input class="w-field" type="password" bind:value={passwordConfirm} autocomplete="new-password" minlength="8" required disabled={loading} />
								</label>
								<button type="submit" class="w-btn w-btn--primary w-btn--lg login-submit" aria-busy={loading} disabled={loading}>
									{loading ? $_('login.auth.creating_account') : $_('login.auth.create_account_button')}
								</button>
							</form>
							{#if error && errorAt === 'form'}
								<div class="w-notice error-message" role="alert"><Icon name="alert" size={16} /><p class="w-notice__title">{error}</p></div>
							{/if}
							{#if connectionDetails && error && errorAt === 'form'}
								<details class="connection-details"><summary>Connection details</summary><pre>{connectionDetails}</pre></details>
							{/if}
							<p class="auth-alt-prompt">
								{$_('login.have_account')} <button type="button" class="auth-link" on:click={() => switchAuthMode('login')}>{$_('login.tabs.login')}</button>
							</p>
						{/if}

						{#if authPolicy.allowGuest}
						<div class="auth-divider">
							<span>{$_('login.auth.guest_access_heading')}</span>
						</div>

						{#if guestExpanded}
							<div class="guest-section">
								<form on:submit|preventDefault={handleGuestLogin}>
									<label class="field-label">
										<span class="field-caption">{$_('login.field_guest_name')}</span>
										<input class="w-field" type="text" bind:value={guestName} autocomplete="nickname" maxlength="20" required disabled={loading} />
									</label>
									<button type="submit" class="w-btn w-btn--lg login-submit" aria-busy={loading} disabled={loading}>
										{loading ? $_('login.guest.joining') : $_('login.guest.join_button')}
									</button>
								</form>
								{#if error && errorAt === 'guest'}
									<div class="w-notice error-message" role="alert"><Icon name="alert" size={16} /><p class="w-notice__title">{error}</p></div>
								{/if}
								<div class="guest-extras">
									<button type="button" on:click={() => (showQR = true)} class="w-btn w-btn--quiet" disabled={loading}>{$_('login.guest.join_qr_button')}</button>
									<a href="/business" class="w-btn w-btn--quiet">{$_('login.guest.business_hub')}</a>
								</div>
							</div>
						{:else}
							<button type="button" class="w-btn w-btn--lg login-submit" on:click={() => { guestExpanded = true; error = ''; errorAt = 'guest'; }}>
								{$_('login.auth.guest_access_link')}
							</button>
						{/if}
						{/if}

					{/if}
				{/if}
				{#if activeLaunchPageConfig?.footerNote}
					<p class="launch-footer-note">{activeLaunchPageConfig.footerNote}</p>
				{/if}
			</div>
		</div>
		<footer class="login-footer">
			<p>{$_('login.footer_note')}</p>
			<nav class="login-footer-links" aria-label="Sign-in links">
				<a href="/privacy">{$_('error_page.privacy')}</a>
				<a href="/terms">{$_('error_page.terms')}</a>
				<!-- Separate from any community account: stays on this device, no login. -->
				<a href="/personal" data-sveltekit-reload title={$_('login.personal_title')}>{$_('login.offline_planner')}</a>
				<label class="login-locale-control">
					<Icon name="globe" size={14} />
					<span aria-hidden="true">{localeLabel}</span>
					<select id="locale-picker" aria-label={$_('login.language.label')} bind:value={selectedLocale} on:change={(event) => setAppLocale((event.currentTarget as HTMLSelectElement).value)}>
						{#each getAvailableLocales() as localeOption}<option value={localeOption.code}>{localeOption.label}</option>{/each}
					</select>
				</label>
			</nav>
		</footer>
	</div>

	{#if showQR}
		<!-- Loaded when asked for: the QR drawing code is not part of the first visit.
		     A failed load is reported by failedScreenLoad.ts. -->
		{#await import('$lib/components/login/LoginQRModal.svelte') then { default: LoginQRModal }}
			<LoginQRModal serverUrl={getServerUrl()} on:close={() => (showQR = false)} />
		{/await}
	{/if}
</div>
