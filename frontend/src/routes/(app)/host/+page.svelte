<script lang="ts">
	/**
	 * The desktop app's front door: make a place for your friends, let them in, let them in again after
	 * the computer was off, or go into somebody else's. One thing at a time; `HostStep` lists the screens.
	 */
	import { onMount, tick } from 'svelte';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import type { StarterChannel } from '$lib/api/auth';
	import { getAuthToken } from '$lib/authSession';
	import { askForCursorInRoom } from '$lib/cursorInRoom';
	import { canUseDesktopHosting, hostCommand, openCommunity, readStoredSignIn, useCommunityAccount } from '$lib/desktopHosting';
	import { AWAY, createHostedCommunity, MAX_NAME, MIN_PASSWORD, rememberAnywhere, rememberSharedAddress, saidAnywhere, sharedAddress } from '$lib/desktopHostFlow';
	import { deviceProofHeader } from '$lib/deviceProof';
	import { cleanHandle, HANDLE_RULE, handleFromName, spareHandle } from '$lib/handleFromName';
	import { findInvitation, parseInvitation, parseJoinAddress, type FarDoor } from '$lib/hostInvites';
	import { asked as wished, listInvitations, newNumber, secretAgain, type Made } from '$lib/invitations';
	import { freshOne, ownPlaceWay, rememberWay, wayOf } from '$lib/invitationWay';
	import { checkCommunityForJoin, leadToRoom } from '$lib/hosting/community';
	import Invitations from '$lib/components/invitations/Invitations.svelte';
	import GetOnWithIt from '$lib/hosting/GetOnWithIt.svelte';
	import { hostProblem, wasStopped } from '$lib/hosting/hostProblem';
	import HostSettings from '$lib/hosting/HostSettings.svelte';
	import InviteCode from '$lib/hosting/InviteCode.svelte';
	import { letter } from '$lib/hosting/letter';
	import OwnerSignIn from '$lib/hosting/OwnerSignIn.svelte';
	import { arrivals, people } from '$lib/hosting/people';
	import { PlainProblem, plainProblem, type Problem } from '$lib/hosting/plainProblem';
	import StarterRooms from '$lib/hosting/StarterRooms.svelte';
	import { firstHostStep, hasOwnPlace, hostState, type HostAccount, type HostStatus, type HostStep } from '$lib/hosting/status';
	import Trouble from '$lib/hosting/Trouble.svelte';
	import { _, currentLocale, getAvailableLocales, setAppLocale } from '$lib/i18n';
	import { savedServers } from '$lib/savedServerStore';
	import { getConfiguredServerUrl, hasForeignScheme, schemeFor } from '$lib/serverUrl';
	import { isTauriRuntime } from '$lib/tauri-platform';
	import { forgetTunnelAddress, isTunnelAddress } from '$lib/tunnelDoor';
	import { initializeTheme } from '$lib/theme/initTheme';
	import Icon from '$lib/components/ui/Icon.svelte';
	import PasswordField from '$lib/components/ui/PasswordField.svelte';
	import '../../../styles/components/desktop-hosting.css';

	const GUIDE = 'https://github.com/AzureFoxStudios/wabi/blob/main/docs/deployment/SELF-HOST-GUIDE.md';
	const languages = getAvailableLocales();
	/** Which button is at work: its label says so, and the others wait. */
	type Button = '' | 'main' | 'away' | 'skip' | 'other';

	let step = $state<HostStep | null>(null);
	let inApp = $state(false);
	let system = $state('');
	let host = $state<HostStatus | null>(null);
	let configured = $state<string | null>(null);
	let busy = $state<Button>('');
	/** It takes longer than a start does as a rule. The first one after an update can: it may move all the data. */
	let slow = $state(false);
	let problem = $state<Problem | null>(null);
	let main = $state<HTMLElement>();
	/** Another page is opening: nothing here may be pressed any more. */
	let leaving = false;
	let gone = false;

	const url = $derived(host?.localUrl ?? '');
	const signedInHere = $derived($savedServers.some((server) => server.url === host?.localUrl));
	const mine = $derived(!!host && hasOwnPlace(host, signedInHere));
	const name = $derived(host?.communityName || $_('host_page.community_on_computer'));
	const others = $derived($savedServers.filter((server) => server.url !== host?.localUrl));
	const life = $derived(hostState(host));
	const trouble = $derived(problem ?? (host?.error ? hostProblem(host.error) : null));
	/** Wabi itself is still open behind this page, unless that was the place that is closed now. */
	const wayBack = $derived(!inApp || !!configured && (configured !== url || host?.ready === true));

	onMount(() => {
		void initializeTheme(false);
		void (async () => {
			configured = getConfiguredServerUrl();
			inApp = await canUseDesktopHosting();
			if (inApp) {
				system = await hostCommand<string>('get_platform');
				// It may be opening by itself: the answer comes when it is open.
				const timer = setTimeout(() => (slow = true), 5000);
				await refresh();
				clearTimeout(timer);
				slow = false;
			}
			if (gone) return;
			const asked = location.hash.slice(1);
			history.replaceState(history.state, '', location.pathname);
			const first = host ? firstHostStep(host, asked, configured, signedInHere) : 'start';
			if (first === 'wifi' || first === 'code') await run('main', toInvite);
			else {
				toFriend = asked === 'invite';
				await show(first);
			}
			step ??= 'start';
		})();
		const timer = setInterval(() => void look(), 2500);
		// Back from the page that opened, and the window kept this one as it was: what it says is old by now.
		const cameBack = (event: PageTransitionEvent) => { if (event.persisted) location.reload(); };
		addEventListener('pageshow', cameBack);
		return () => { gone = true; clearInterval(timer); removeEventListener('pageshow', cameBack); };
	});

	async function show(next: HostStep) {
		step = next;
		problem = null;
		more = false;
		// Whoever goes to the settings no longer asks for an invitation, and whoever sees "closed" didn't come from them.
		if (next === 'settings') toFriend = false;
		if (next === 'settings' || next === 'closed') fromSettings = false;
		if (next === 'closed') shared = sharedAddress(localStorage, host);
		await tick();
		main?.scrollTo(0, 0);
		const first = matchMedia('(pointer: fine)').matches ? main?.querySelector<HTMLElement>('[data-first]') : null;
		(first ?? main?.querySelector<HTMLElement>('h1'))?.focus({ preventScroll: true });
	}
	async function run(button: Button, action: () => Promise<void>, explain = hostProblem) {
		if (busy) return;
		busy = button;
		problem = null;
		const timer = setTimeout(() => (slow = true), 5000);
		try { await action(); } catch (cause) { problem = wasStopped(cause) ? null : explain(cause); }
		clearTimeout(timer);
		slow = false;
		if (leaving) return;
		busy = '';
		await refresh();
	}

	/** Whoever waits for a start needs a way out of it. The start gives up then, and `run` tidies up. `false`: the app did not do it. */
	const stopStarting = () => hostCommand('host_stop').then(() => true, () => false);

	let asking = false;
	/** It ran while this page was open, so "Wabi was shut down" is not why it is closed. */
	let ranHere = $state(false);
	async function refresh() {
		if (!inApp || busy || asking || gone) return;
		asking = true;
		try {
			const now = await hostCommand<HostStatus>('host_status');
			if (!host) problem = null; // it could not be read before
			host = now;
			ranHere ||= now.running;
		}
		catch (cause) { problem ??= hostProblem(cause); }
		asking = false;
	}
	/** Every few seconds: does it still run, is the code still good, has somebody come? */
	let looking = false;
	async function look() {
		if (looking) return;
		looking = true;
		try { await lookOnce(); } finally { looking = false; }
	}
	async function lookOnce() {
		await refresh();
		if (busy || gone) return;
		if (code?.until && Date.now() >= code.until) { code = null; tooOld = true; }
		if (host && !host.running && step && ['ready', 'wifi', 'code', 'invites', 'here', 'owner', 'moved'].includes(step)) return show('closed');
		if (step !== 'code' || !code || !known) return;
		const asked = known;
		const names = await arrivals(url, asked).catch(() => []);
		// Meanwhile somebody may have pressed something, or asked for another code.
		if (names.length && step === 'code' && !busy && !leaving && known === asked) { here = names; await show('here'); }
	}

	// ---------- going in ----------
	async function open(server: string) {
		// The place on this computer may stand where a way to another house once was.
		if (server === url) forgetTunnelAddress(server);
		await openCommunity(server);
		leaving = true;
	}
	/** The first time: straight into the room. The set-up for owners comes with the next start. */
	async function goIn(cursor = false) {
		await leadToRoom(url).catch(() => { /* then Wabi opens as on any other day */ });
		if (cursor) askForCursorInRoom();
		await open(url);
	}

	// ---------- make a place ----------
	let placeName = $state('');
	let person = $state('');
	/** The permanent @name. It follows the name until somebody picks their own, or the name gives none. */
	let picked = $state<string | null>(null);
	let password = $state('');
	let rooms = $state<StarterChannel[]>([{ name: 'general', kind: 'text' }, { name: 'general', kind: 'voice' }]);
	/** Only a name and a password. */
	let quick = $state(false);
	/** Somebody who runs servers: the fold is open, and the settings come next. */
	let everything = $state(false);
	let more = $state(false);
	const suggested = $derived(handleFromName(person));
	const handle = $derived(picked === null ? suggested : cleanHandle(picked));
	const ownName = $derived(person.trim() ? $_('host_page.place_of', { values: { name: person.trim() } }) : '');
	const called = $derived(placeName.trim() || ownName);
	const at = $derived(!problem ? '' : /_place_name/.test(problem.text) ? 'community-name' : /_handle/.test(problem.text) ? 'owner-handle' : /_name/.test(problem.text) ? 'owner-name' : /_password/.test(problem.text) ? 'owner-password' : 'form');

	function toMake(how: 'plain' | 'quick' | 'everything' = 'plain') {
		quick = how === 'quick';
		everything = how === 'everything';
		void show('make');
		more = everything;
	}
	/** Wabi has just made up an @name, and nothing was typed or pressed since. */
	let unseen = false;
	function nameIsDone() { if (person.trim() && !suggested && picked === null) { picked = spareHandle(); unseen = true; } }
	async function pickHandle() { picked = suggested || spareHandle(); await tick(); document.getElementById('owner-handle')?.focus(); }
	function typed(event: Event) {
		unseen = false;
		if (problem && (event.target as HTMLElement).id === at) problem = null;
	}
	function wrong(): Problem | null {
		if (!person.trim()) return { text: 'join_page.problem_name_missing' };
		if (!HANDLE_RULE.test(handle)) return { text: 'join_page.problem_handle' };
		return password.length < MIN_PASSWORD ? { text: 'join_page.problem_password_short' } : null;
	}
	async function makeIt(button: 'main' | 'skip') {
		if (busy) return;
		nameIsDone();
		// It stays for good, so it is seen before it is taken: this press only shows it.
		if (unseen) { unseen = false; problem = null; await tick(); return document.getElementById('owner-handle')?.focus(); }
		problem = wrong();
		if (!problem) await run(button, async () => {
			const made = await createHostedCommunity(hostCommand, { communityName: called, username: person, password, handle, starterChannels: rooms });
			useCommunityAccount(made.host.localUrl!, made.account, called);
			password = '';
			host = await hostCommand<HostStatus>('host_status');
			rememberSharedAddress(localStorage, host, '');
			if (!host.ready || host.setupRequired !== false) { await show('start'); throw new PlainProblem('host_page.err_owner_saved'); }
			if (quick || button === 'skip') await goIn();
			else await show(everything ? 'settings' : 'ready');
		});
		if (at === 'owner-handle') picked ??= handle;
		await tick();
		if (at && at !== 'form') document.getElementById(at)?.focus();
	}

	// ---------- let friends in ----------
	/** Somebody asked for an invitation before the place was open or before they had signed in. */
	let toFriend = $state(false);
	let fromSettings = $state(false);
	let addresses = $state<string[]>([]);
	let address = $state('');
	/** `door`: it works from another house too. */
	let code = $state.raw<{ id: string; token: string; /** Null: it does not run out. */ until: number | null; door?: FarDoor } | null>(null);
	let tooOld = $state(false);
	let known = $state.raw<Set<number> | null>(null);
	let here = $state<string[]>([]);
	/** What friends were last given: '' for nobody was let in yet, null for not known. */
	let shared = $state<string | null>(null);
	/** The Wi-Fi is shut, and friends in other houses get in. */
	const onlyAway = $derived(host?.sharing === 'away');
	const way = $derived(host ? ownPlaceWay({
		command: hostCommand, host, token: () => getAuthToken(url), store: localStorage, address: onlyAway ? '' : address,
		letter: (secret, terms) => letter($_, $currentLocale, name, secret, terms)
	}) : null);
	const send = $derived(code && way ? way.write({ ...code, expiresAt: 0, uses: 1 }, { until: code.until, places: 1 }) : null);
	const link = $derived(send?.link ?? '');
	const message = $derived(send?.message ?? '');
	const names = $derived(new Intl.ListFormat($currentLocale ?? 'en').format(here));

	async function start(): Promise<void> {
		if (!host?.running) host = await hostCommand<HostStatus>('host_start');
		if (!host.ready) throw host.error ? new Error(host.error) : new PlainProblem('host_page.problem_start');
	}
	async function openWifi(): Promise<void> {
		// First the addresses: without one nobody could come, and the place would stand open for nothing.
		addresses = await hostCommand<string[]>('host_lan_addresses');
		if (!addresses.length) throw new PlainProblem('host_page.problem_no_network');
		if (!addresses.includes(address)) address = addresses[0];
		if (host?.sharing !== 'lan') host = await hostCommand<HostStatus>('host_sharing', { lan: true, confirm: true });
		if (host.error) throw new Error(host.error);
	}
	async function openAway(): Promise<void> {
		if (host?.sharing !== 'away') host = await hostCommand<HostStatus>('host_sharing', { lan: false, away: true, confirm: true });
		if (host.error) throw new Error(host.error);
	}
	/** "It stays shut" has to be true, also after a try to open it that broke off halfway. */
	async function stayShut(): Promise<void> {
		if (host?.running && host.sharing !== 'local') host = await hostCommand<HostStatus>('host_sharing', { lan: false, confirm: true });
		if (host?.error) throw new Error(host.error);
	}
	async function toInvite(): Promise<void> {
		toFriend = true;
		if (!host?.running) return show('closed');
		await readStoredSignIn(url);
		if (!await ensureFreshAccessToken(url).catch(() => false) || !getAuthToken(url)) return show('owner');
		if (host.sharing === 'local' || !saidAnywhere(localStorage, host)) return show('wifi');
		await show('code');
		await makeCode();
	}
	/** The one from the last look, if nobody has been given it. Otherwise the list fills with links nobody ever saw. */
	async function unusedCode(): Promise<typeof code> {
		const one = freshOne(localStorage, host!, (await listInvitations(url)).invitations);
		return one ? { id: one.id, token: await secretAgain(url, one.id), until: one.until, door: wayOf(localStorage, host!, one.id)?.door } : null;
	}
	/** An answer that got lost brings the same one again, not a second. */
	let wish = newNumber();
	/** Somebody may have it from now on. */
	function given() { if (code && host) rememberWay(localStorage, host, code.id, { door: code.door }); }
	async function makeCode(another = false): Promise<void> {
		code = null;
		tooOld = false;
		if (!onlyAway) await openWifi();
		// Whoever is here already is no news. Without this list the page can't say "Mia is here".
		known = await people(url).then((list) => new Set(list.map(({ userId }) => userId)), () => null);
		try {
			const before = another ? null : await unusedCode().catch(() => null);
			if (before) code = before;
			else {
				const made = await hostCommand<Made>('host_invite', { token: getAuthToken(url), invitation: wished({ whom: '', people: '1', time: '168', once: wish }), anywhere: true });
				wish = newNumber();
				rememberWay(localStorage, host!, made.id, { door: made.door, fresh: true });
				code = { id: made.id, token: made.token, until: made.expiresAt * 1000, door: made.door };
			}
		} catch (cause) {
			if (!String(cause).includes('Owner access required')) throw cause;
			await show('owner');
			throw new PlainProblem('host_page.problem_not_owner');
		}
		letIn();
		toFriend = false;
	}
	function letIn() {
		// An address of the Wi-Fi stays remembered: friends at home may still have its link.
		if (!onlyAway) rememberSharedAddress(localStorage, host!, address);
		else if (!sharedAddress(localStorage, host)) rememberSharedAddress(localStorage, host!, AWAY);
	}
	/** All of them, for the owner. It works too while nobody gets in: then it says who came before. */
	async function toInvitations(): Promise<void> {
		if (!host?.running) return show('closed');
		await readStoredSignIn(url);
		if (!await ensureFreshAccessToken(url).catch(() => false) || !getAuthToken(url)) return show('owner');
		if (host.sharing === 'lan' && !address) {
			addresses = await hostCommand<string[]>('host_lan_addresses').catch(() => []);
			const before = sharedAddress(localStorage, host);
			address = addresses.find((one) => one === before) ?? addresses[0] ?? '';
		}
		await show('invites');
	}
	async function fromWifi(away = false) {
		await (away ? openAway() : openWifi());
		letIn();
		rememberAnywhere(localStorage, host!);
		if (fromSettings) { fromSettings = false; return show('settings'); }
		await toInvite();
	}
	async function signIn(owner: string, secret: string) {
		// This window's own proof, so somebody guessing at the owner's name cannot make it wait.
		const [deviceProof] = Object.values(deviceProofHeader(url));
		useCommunityAccount(url, await hostCommand<HostAccount>('host_account', { username: owner, password: secret, register: false, deviceProof }), host?.communityName || undefined);
	}
	/** After the computer was off. Opening it to the Wi-Fi again is always somebody's own press. */
	async function openAgain(who: 'friends' | 'away' | 'me') {
		await start();
		if (host?.setupRequired) return toMake();
		if (who === 'me') await stayShut();
		else if (who === 'away') await openAway();
		else if (shared !== '') {
			await openWifi();
			const before = shared === AWAY ? '' : shared;
			if (before && !addresses.includes(before)) return show('moved');
			rememberSharedAddress(localStorage, host!, before || address);
		}
		if (who !== 'me' && toFriend) return toInvite();
		await open(url);
	}

	async function byItself(event: Event & { currentTarget: HTMLInputElement }) {
		const box = event.currentTarget;
		await run('other', async () => { host = await hostCommand<HostStatus>('host_by_itself', { on: box.checked }); });
		box.checked = !!host?.byItself;
	}

	// ---------- go to somebody else's ----------
	let typedLink = $state('');
	async function join() {
		const given = typedLink.trim();
		const found = findInvitation(given) ?? (given.includes('#') ? given : '');
		if (found) {
			if (parseInvitation(found).door && !inApp) throw new PlainProblem('join_page.problem_needs_app');
			leaving = true;
			// In a browser an invitation opens on the page of its own server.
			return location.assign(isTauriRuntime() ? `/join#ticket=${encodeURIComponent(found)}` : found);
		}
		// A single word is no address, and "no https" would be a strange answer to it.
		if (given && hasForeignScheme(given)) throw new PlainProblem('join_page.problem_link');
		if (given && given !== 'localhost' && !/[.:]/.test(given)) throw new PlainProblem('join_page.problem_link');
		const server = await parseJoinAddress(!given || /^https?:\/\//i.test(given) ? given : `${schemeFor(given)}://${given}`);
		await checkCommunityForJoin(server);
		await open(server);
	}
	async function joinCopied() {
		try { typedLink = await navigator.clipboard.readText(); }
		catch { throw new PlainProblem('host_page.problem_clipboard'); }
		await join();
	}
	const joinProblem = (cause: unknown) => plainProblem(cause, 'join_page.problem_link');

	function back() {
		const to = step === 'wifi' && fromSettings ? 'settings' : 'start';
		toFriend = fromSettings = false;
		void show(to);
	}
</script>

<!-- Before the name field is left: what a press goes past was on the screen. -->
<svelte:window onpointerdowncapture={() => (unseen = false)} />
<svelte:head><title>{$_('host_page.title')}</title><meta name="description" content={$_('host_page.meta_desc')} /></svelte:head>

{#snippet press(button: Button, label: string, doing: string)}<span class="w-btn__swap"><span>{label}</span><span>{busy === button ? doing : ''}</span></span>{/snippet}
<!-- For everything that starts the server, or starts it again. -->
{#snippet slowly()}{#if slow}<p class="under-button" role="status">{$_('host_page.start_takes')} <button type="button" class="text-link" onclick={stopStarting}>{$_('host_page.stop')}</button></p>{/if}{/snippet}
<!-- Below a field stands either what is wrong with it or what to know about it. -->
{#snippet foot(field: string, hint = '')}
	{#if hint || at === field}<p class="w-field-foot" id="{field}-foot">
		{#if problem && at === field}<span class="w-field-error" role="alert"><Icon name="alert" />{$_(problem.text)}</span>
		{:else}<span class="w-field-hint">{hint}</span>{/if}
	</p>{/if}
{/snippet}

<!-- Somebody switched it off in Admin: they know before they press that an invitation switches it on. -->
{#snippet switchesOn()}{#if host?.accessOff}<p class="switches-on">{$_('host_page.invite_switches_on')}</p>{/if}{/snippet}

{#snippet otherAddress(chosen?: () => void)}
	{#if addresses.length > 1}
		<label class="w-label" for="lan-address">{$_('host_page.help_address')}</label>
		<select class="w-field" id="lan-address" bind:value={address} onchange={chosen}>{#each addresses as one (one)}<option value={one}>{one}</option>{/each}</select>
	{/if}
{/snippet}

<main class="desktop-communities" class:one-thing={step !== 'settings' && step !== 'invites'} bind:this={main}>
	<div class="one-thing__top">
		{#if step && step !== 'start' && step !== 'closed'}<button type="button" class="w-btn w-btn--quiet w-btn--sm host-back" disabled={!!busy} onclick={back}><Icon name="arrowLeft" size={16} />{$_('host_page.go_back')}</button>{/if}
		<select class="w-field host-language" aria-label={$_('host_page.language')} value={$currentLocale} onchange={(event) => void setAppLocale(event.currentTarget.value)}>
			{#each languages as { code, label } (code)}<option value={code}>{label}</option>{/each}
		</select>
	</div>

	{#if !step}
		<p role="status">{$_('host_page.checking')}</p>
		{@render slowly()}

	{:else if step === 'start'}
		{@const places = mine || others.length > 0}
		<header><h1 tabindex="-1">{places ? $_('host_page.nav_mine') : $_('host_page.start_title')}</h1></header>
		<Trouble problem={trouble} />
		<Trouble problem={host?.olderFiles ? { text: 'host_page.older_files', detail: host.olderFiles } : null} />
		{#if places}
			<ul class="community-list">
				{#if mine}<li>
					<div class="community-description"><strong>{name}</strong>
						<p class="host-state" data-state={life}>{$_(life === 'failed' ? 'host_page.state_failed' : life === 'starting' ? 'host_page.state_starting' : life === 'stopped' ? 'host_page.state_closed' : host?.sharing === 'lan' ? 'host_page.state_wifi' : onlyAway ? (host?.awayOff ? 'host_page.state_away_off' : 'host_page.state_away') : 'host_page.state_alone')}</p>
					</div>
					<div class="row">
						<button type="button" class="w-btn w-btn--primary" disabled={!!busy} aria-busy={busy === 'main'} onclick={() => host?.ready ? run('main', () => open(url)) : show('closed')}>{@render press('main', $_('host_page.go_in'), $_('host_page.opening'))}</button>
						<button type="button" class="w-btn" disabled={!!busy} onclick={() => run('other', toInvite)}>{$_('host_page.invite_friend')}</button>
						<button type="button" class="w-btn w-btn--quiet" disabled={!!busy} onclick={() => show('settings')}>{$_('host_page.settings_title')}</button>
					</div>
					{@render switchesOn()}
				</li>{/if}
				{#each others as server (server.url)}<li>
					<div class="community-description"><strong>{server.effectiveName}</strong><p>{[server.lastUsername && `@${server.lastUsername}`, !isTunnelAddress(server.url) && server.url].filter(Boolean).join(' · ')}</p></div>
					<button type="button" class="w-btn" disabled={!!busy} onclick={() => run('other', () => open(server.url))}>{$_('host_page.go_in')}</button>
				</li>{/each}
			</ul>
		{/if}
		{#if inApp && !host}
			<div class="actions"><button type="button" class="w-btn w-btn--lg" disabled={!!busy} onclick={() => run('other', async () => { /* looking again is all */ })}>{$_('host_page.try_again')}</button></div>
		{/if}
		<div class="choices">
			{#if inApp && host && !mine}
				<button type="button" class="choice" disabled={!!busy || !host.binaryAvailable} onclick={() => toMake()}><strong>{$_('host_page.make_title')}</strong><span>{host.binaryAvailable ? $_('host_page.make_text') : $_('host_page.missing_binary')}</span></button>
			{/if}
			<button type="button" class="choice" disabled={!!busy} onclick={() => show('join')}><strong>{$_('host_page.have_invitation')}</strong><span>{$_('host_page.have_invitation_text')}</span></button>
		</div>
		{#if !inApp}<p class="needs-app">{$_('host_page.requires_desktop')}</p>{/if}
		{#if inApp && host?.binaryAvailable && !places}<GetOnWithIt does={$_('host_page.start_skips')} doing="" disabled={!!busy} onclick={() => toMake('quick')} />{/if}
		<footer class="ways">
			{#if inApp}<button type="button" class="text-link" disabled={!!busy} onclick={() => show('servers')}>{$_('host_page.have_servers')}</button>{/if}
			{#if wayBack}<a class="text-link" href="/">{$_('host_page.back')}</a>{/if}
		</footer>

	{:else if step === 'servers'}
		<header><h1 tabindex="-1">{$_('host_page.have_servers')}</h1></header>
		<div class="choices">
			<button type="button" class="choice" onclick={() => show('join')}><strong>{$_('host_page.servers_connect')}</strong><span>{$_('host_page.servers_connect_text')}</span></button>
			{#if mine}<button type="button" class="choice" onclick={() => show('settings')}><strong>{$_('host_page.settings_title')}</strong><span>{$_('host_page.servers_settings_text')}</span></button>
			{:else if host?.binaryAvailable}<button type="button" class="choice" onclick={() => toMake('everything')}><strong>{$_('host_page.servers_here')}</strong><span>{$_('host_page.servers_here_text')}</span></button>{/if}
			<a class="choice" href={GUIDE} target="_blank" rel="noreferrer"><strong>{$_('host_page.servers_alone')}</strong><span>{$_('host_page.servers_alone_text')}</span></a>
		</div>

	{:else if step === 'join'}
		<header><h1 tabindex="-1">{$_('host_page.join_title')}</h1></header>
		<form novalidate onsubmit={(event) => { event.preventDefault(); void run('main', join, joinProblem); }}>
			<label class="w-label" for="join-address">{$_('host_page.join_address_label')}</label>
			<input class="w-field" id="join-address" data-first bind:value={typedLink} oninput={() => (problem = null)} disabled={!!busy} aria-invalid={problem?.text === 'join_page.problem_link' || problem?.text === 'join_page.problem_needs_https' || undefined} placeholder="wabi://join#…" autocomplete="off" autocapitalize="none" spellcheck="false" />
			<Trouble {problem} />
			<button class="w-btn w-btn--primary w-btn--lg" disabled={!!busy} aria-busy={busy === 'main'}>{@render press('main', $_('host_page.go_on'), $_('host_page.moment'))}</button>
		</form>
		<GetOnWithIt does={$_('host_page.join_skips')} doing={$_('host_page.moment')} busy={busy === 'skip'} disabled={!!busy} onclick={() => run('skip', joinCopied, joinProblem)} />

	{:else if step === 'make'}
		<header><h1 tabindex="-1">{$_('host_page.make_title')}</h1></header>
		<form novalidate oninput={typed} onsubmit={(event) => { event.preventDefault(); void makeIt('main'); }}>
			{#if !quick}
				<label class="w-label" for="community-name">{$_('host_page.place_name')}</label>
				<input class="w-field" id="community-name" data-first bind:value={placeName} disabled={!!busy} maxlength="80" autocomplete="off" placeholder={ownName || $_('host_page.community_ph')} aria-invalid={at === 'community-name' || undefined} aria-describedby="community-name-foot" />
				{@render foot('community-name')}
			{/if}
			<label class="w-label" for="owner-name">{$_('join_page.name')}</label>
			<input class="w-field" id="owner-name" data-first={quick || undefined} bind:value={person} onblur={nameIsDone} disabled={!!busy} maxlength={MAX_NAME} autocomplete="username" autocapitalize="words" spellcheck="false" aria-invalid={at === 'owner-name' || undefined} aria-describedby="owner-name-foot" />
			{#if picked === null && handle && at !== 'owner-name'}
				<p class="w-field-foot" id="owner-name-foot"><span class="w-field-hint">{$_('join_page.handle_line', { values: { handle: `@${handle}` } })} <button type="button" class="text-link" disabled={!!busy} onclick={pickHandle}>{$_('join_page.handle_pick')}</button></span></p>
			{:else}{@render foot('owner-name', $_('join_page.name_hint'))}{/if}
			{#if picked !== null}
				<label class="w-label" for="owner-handle">{$_('login.field_handle')}</label>
				<span class="w-field"><span class="handle-prefix" aria-hidden="true">@</span><input id="owner-handle" bind:value={picked} disabled={!!busy} maxlength="33" autocomplete="off" autocapitalize="none" spellcheck="false" aria-invalid={at === 'owner-handle' || undefined} aria-describedby="owner-handle-foot" /></span>
				{@render foot('owner-handle', $_('join_page.handle_hint'))}
			{/if}
			<label class="w-label" for="owner-password">{$_('login.auth.password_placeholder')}</label>
			<PasswordField id="owner-password" bind:value={password} disabled={!!busy} autocomplete="new-password" invalid={at === 'owner-password'} aria-describedby="owner-password-foot" />
			{@render foot('owner-password', $_('host_page.password_hint'))}
			{#if quick}{#if called}<p class="will-be">{$_('host_page.will_be_called', { values: { name: called } })}</p>{/if}
			{:else}
				<button type="button" class="w-disclosure" aria-expanded={more} aria-controls={more ? 'make-more' : undefined} onclick={() => (more = !more)}><Icon name="chevRight" size={16} />{$_('common.more')}</button>
				{#if more}<div class="w-disclosure__body" id="make-more"><StarterRooms bind:rooms disabled={!!busy} /></div>{/if}
			{/if}
			{#if !at || at === 'form'}<Trouble problem={trouble} />{/if}
			<button class="w-btn w-btn--primary w-btn--lg" disabled={!!busy} aria-busy={busy === 'main'}>{@render press('main', $_('host_page.make_it'), $_('host_page.making'))}</button>
			{#if busy}<p class="w-field-hint waiting" role="status">{$_('host_page.making_takes')}{#if slow}{' '}<button type="button" class="text-link" onclick={stopStarting}>{$_('host_page.stop')}</button>{/if}</p>{/if}
		</form>
		{#if !quick}<GetOnWithIt does={$_('host_page.make_skips')} doing={$_('host_page.making')} busy={busy === 'skip'} disabled={!!busy} onclick={() => makeIt('skip')} />{/if}

	{:else if step === 'ready'}
		<header><h1 tabindex="-1">{$_('host_page.ready_title', { values: { name } })}</h1><p>{$_('host_page.ready_text')}</p>{@render switchesOn()}</header>
		<Trouble problem={trouble} />
		<div class="actions"><button type="button" class="w-btn w-btn--primary w-btn--lg" disabled={!!busy} aria-busy={busy === 'main'} onclick={() => run('main', toInvite)}>{@render press('main', $_('host_page.invite_friend'), $_('host_page.moment'))}</button></div>
		<GetOnWithIt does={$_('host_page.ready_skips')} doing={$_('host_page.opening')} busy={busy === 'skip'} disabled={!!busy} onclick={() => run('skip', goIn)} />

	{:else if step === 'owner'}
		<header><h1 tabindex="-1">{$_('host_page.owner_title')}</h1><p>{$_('host_page.owner_text')}</p></header>
		<Trouble problem={trouble} />
		<OwnerSignIn first busy={busy === 'main'} disabled={!!busy} onsubmit={(owner, secret) => run('main', async () => { await signIn(owner, secret); await toInvite(); })} />

	{:else if step === 'wifi'}
		<header><h1 tabindex="-1">{$_('host_page.wifi_title')}</h1><p>{$_('host_page.wifi_text')}</p>
			{#if system !== 'linux'}<p>{$_('host_page.wifi_system_asks')}</p>{/if}{#if toFriend}{@render switchesOn()}{/if}</header>
		<Trouble problem={trouble} />
		<div class="actions"><button type="button" class="w-btn w-btn--primary w-btn--lg" disabled={!!busy} aria-busy={busy === 'main'} onclick={() => run('main', () => fromWifi())}>{@render press('main', $_('host_page.wifi_let_in'), $_('host_page.opening'))}</button></div>
		<GetOnWithIt label={$_('host_page.only_away')} does={$_('host_page.only_away_text')} doing={$_('host_page.opening')} busy={busy === 'away'} disabled={!!busy} onclick={() => run('away', () => fromWifi(true))} />
		{#if !fromSettings}<GetOnWithIt does={$_('host_page.wifi_skips')} doing={$_('host_page.opening')} busy={busy === 'skip'} disabled={!!busy} onclick={() => run('skip', async () => { await stayShut(); await goIn(); })} />{/if}
		{@render slowly()}

	{:else if step === 'code'}
		<header><h1 tabindex="-1">{$_(message ? 'host_page.send_title' : 'host_page.code_title')}</h1></header>
		<Trouble {problem} />
		{#if code && (link || message)}
			{#if !message}<div class="w-notice w-notice--info" role="status"><Icon name="info" /><div>
				<p class="w-notice__text">{$_('host_page.only_wifi')}</p>
				<button type="button" class="text-link" disabled={!!busy} onclick={() => run('other', () => makeCode(true))}>{$_('host_page.try_again')}</button>
			</div></div>{/if}
			<InviteCode {link} {message} ongiven={given} />
			{#if onlyAway}<p>{$_('host_page.with_you_shut')} <button type="button" class="text-link" disabled={!!busy} onclick={() => show('wifi')}>{$_('host_page.enable_lan')}</button></p>{/if}
			<p>{code.until ? $_('host_page.code_until', { values: { time: new Date(code.until).toLocaleString($currentLocale ?? undefined, { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' }) } }) : $_('invitations.forever')} <button type="button" class="text-link" disabled={!!busy} onclick={() => run('other', toInvitations)}>{$_('invitations.all')}</button></p>
			{#if known}<p class="code-waiting" role="status"><span class="w-dot" aria-hidden="true"></span>{$_('host_page.code_waiting')}</p>{/if}
			<button type="button" class="w-disclosure" aria-expanded={more} aria-controls={more ? 'code-more' : undefined} onclick={() => (more = !more)}><Icon name="chevRight" size={16} />{$_('host_page.help_title')}</button>
			{#if more}<div class="w-disclosure__body code-help" id="code-more">
				{#if onlyAway}<p>{$_('host_page.help_away')}</p>
				{:else}
					<p>{$_('host_page.help_same_wifi')}</p>
					{#if system !== 'linux'}<p>{$_('host_page.help_system_asks')}</p>{/if}
					{@render otherAddress(() => rememberSharedAddress(localStorage, host!, address))}
				{/if}
				<button type="button" class="w-btn" disabled={!!busy} onclick={() => run('other', () => makeCode(true))}>{$_('host_page.help_new_link')}</button>
				{@render switchesOn()}
			</div>{/if}
		{:else if busy}<p role="status">{$_('host_page.making_invitation')}</p>
		{:else}
			{#if tooOld}<p>{$_('host_page.code_too_old')}</p>{/if}
			{@render switchesOn()}
			<div class="actions"><button type="button" class="w-btn w-btn--primary w-btn--lg" onclick={() => run('main', () => makeCode(true))}>{tooOld ? $_('host_page.help_new_link') : $_('host_page.try_again')}</button></div>
		{/if}
		<GetOnWithIt does={$_('host_page.code_skips')} doing={$_('host_page.opening')} busy={busy === 'skip'} disabled={!!busy} onclick={() => run('skip', goIn)} />

	{:else if step === 'invites' && way}
		<header><h1 tabindex="-1">{$_('invitations.title')}</h1></header>
		<Trouble problem={trouble} />
		{#if host?.sharing === 'local'}<p>{$_('invitations.own_shut')} <button type="button" class="text-link" disabled={!!busy} onclick={() => show('wifi')}>{$_('invitations.own_open')}</button></p>{/if}
		<Invitations server={url} {way} scan={$_('host_page.code_scan')} cards={false} own />

	{:else if step === 'here'}
		<header><h1 tabindex="-1">{$_('host_page.here_title', { values: { names, count: here.length } })}</h1>{@render switchesOn()}</header>
		<Trouble problem={trouble} />
		<div class="actions">
			<button type="button" class="w-btn w-btn--primary w-btn--lg" disabled={!!busy} aria-busy={busy === 'main'} onclick={() => run('main', () => goIn(true))}>{@render press('main', $_('host_page.say_hi'), $_('host_page.opening'))}</button>
			<button type="button" class="w-btn w-btn--lg" disabled={!!busy} onclick={() => run('other', toInvite)}>{$_('host_page.invite_another')}</button>
		</div>

	{:else if step === 'closed'}
		{@const alone = shared === ''}
		<header><h1 tabindex="-1">{alone ? $_('host_page.closed_alone_title', { values: { name } }) : $_('host_page.closed_title')}</h1>{#if !host?.error && !ranHere}<p>{$_(alone ? 'host_page.closed_alone_text' : 'host_page.closed_text', { values: { name } })}</p>{/if}{#if toFriend}{@render switchesOn()}{/if}</header>
		<Trouble problem={trouble} />
		<div class="actions"><button type="button" class="w-btn w-btn--primary w-btn--lg" disabled={!!busy} aria-busy={busy === 'main'} onclick={() => run('main', () => openAgain('friends'))}>{@render press('main', $_(alone ? 'host_page.wifi_open' : 'host_page.let_in_again'), $_('host_page.opening'))}</button></div>
		{#if !alone}
			<p class="under-button">{$_('host_page.let_in_text')}</p>
			{#if host && saidAnywhere(localStorage, host)}
				<GetOnWithIt label={$_('host_page.only_away')} does={$_('host_page.only_away_text')} doing={$_('host_page.opening')} busy={busy === 'away'} disabled={!!busy} onclick={() => run('away', () => openAgain('away'))} />
				<label class="w-choice by-itself"><input type="checkbox" class="w-check" checked={host.byItself} disabled={!!busy} onchange={byItself} /><span>{$_('host_page.by_itself')}</span></label>
			{/if}
			<GetOnWithIt does={$_('host_page.closed_skips')} doing={$_('host_page.opening')} busy={busy === 'skip'} disabled={!!busy} onclick={() => run('skip', () => openAgain('me'))} />
		{/if}
		{@render slowly()}
		<footer class="ways"><button type="button" class="text-link" disabled={!!busy} onclick={back}>{$_('host_page.nav_mine')}</button><button type="button" class="text-link" disabled={!!busy} onclick={() => show('settings')}>{$_('host_page.settings_title')}</button></footer>

	{:else if step === 'moved'}
		<header><h1 tabindex="-1">{$_('host_page.moved_title')}</h1><p>{$_('host_page.moved_text')}</p></header>
		<Trouble problem={trouble} />
		<InviteCode link={address} first alt={$_('host_page.qr_alt_address')} />
		{@render otherAddress()}
		<div class="actions"><button type="button" class="w-btn w-btn--lg" disabled={!!busy} aria-busy={busy === 'main'} onclick={() => run('main', async () => { rememberSharedAddress(localStorage, host!, address); await (toFriend ? toInvite() : open(url)); })}>{@render press('main', $_('host_page.moved_done'), $_('host_page.opening'))}</button></div>

	{:else if host}
		<HostSettings bind:host busy={!!busy} {slow} {stopStarting} problem={trouble}
			run={(action) => run('other', action)}
			enter={() => host?.ready ? run('other', () => open(url)) : show('closed')}
			invite={() => run('other', toInvite)}
			invitations={() => run('other', toInvitations)}
			openWifi={() => { fromSettings = true; void show('wifi'); }}
			{signIn} />
	{/if}
</main>
