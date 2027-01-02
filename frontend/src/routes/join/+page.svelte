<script lang="ts">
	import { onMount, tick, type Snippet } from 'svelte';
	import { writable } from 'svelte/store';
	import { inkLogo } from '$lib/actions/inkLogo';
	import { _, currentLocale, getAvailableLocales, setAppLocale } from '$lib/i18n';
	import { getAuthToken, getStoredUsername, isTemporaryGuestSession } from '$lib/authSession';
	import { leaveCommunityAccount, openCommunity, readStoredSignIn, useCommunityAccount } from '$lib/desktopHosting';
	import { cleanHandle, HANDLE_RULE, handleFromName, spareHandle } from '$lib/handleFromName';
	import { parseInvitation, type JoinInvitation } from '$lib/hostInvites';
	import { askAboutInvitation, type Standing } from '$lib/invitationStanding';
	import { bringApp, bringRoom } from '$lib/hosting/bringApp';
	import GetOnWithIt from '$lib/hosting/GetOnWithIt.svelte';
	import { askForFace, checkCommunityForJoin, faceOnThisPage, skipWelcome, type Face, type Room } from '$lib/hosting/community';
	import { joiningWith, MadeBefore } from '$lib/hosting/joining';
	import { PlainProblem, plainProblem, type Problem } from '$lib/hosting/plainProblem';
	import type { HostAccount } from '$lib/hosting/status';
	import { namedLike } from '$lib/hosting/sameName';
	import { savedServers } from '$lib/savedServerStore';
	import { handOverStaffReset } from '$lib/staffPasswordReset';
	import { isDesktopTauri, isTauriRuntime } from '$lib/tauri-platform';
	import { initializeTheme } from '$lib/theme/initTheme';
	import Icon from '$lib/components/ui/Icon.svelte';
	import PasswordField from '$lib/components/ui/PasswordField.svelte';
	import '../../styles/components/desktop-hosting.css';

	const languages = getAvailableLocales();
	/** The name somebody has typed, for the next time this page opens. Never the password. */
	const TYPED = 'wabi.join.name';
	/** The next start screen says "You're in" instead of the steps of a start (src/app.html). */
	const JOINED = 'wabi.join.joined';

	let invitation = $state<JoinInvitation | null>(null);
	/** The place this leads to: where the invitation comes from, or whoever sent this page. */
	let server = $state('');
	let join: ReturnType<typeof joiningWith> | undefined;
	/** From another house: the app opens the way itself, and `server` is where that way begins. */
	let far = $state.raw<ReturnType<typeof import('$lib/hosting/fromAfar').comeFromAfar> | null>(null);
	/** They have an account there already: only the name and the password count. */
	let returning = $state(false);
	/** The account is made, but this computer is not at home there yet. Its name and password stand as they are. */
	let made = $state.raw<HostAccount | null>(null);
	/** Somebody left this page: nothing goes on behind the next one. */
	let gone = false;
	/** Who is signed in on this device while somebody else fills in the form. */
	let before = $state('');
	let view = $state<'form' | 'known' | 'in' | 'lost' | 'ended' | null>(null);
	/** What the place says about this link. Only known once it has answered. */
	let standing = $state.raw<Standing | null>(null);
	let face = $state<Face | null>(null);
	let inApp = $state(false);

	let name = $state('');
	/** The permanent @name. It follows the name until somebody picks their own, or the name gives none. */
	let picked = $state<string | null>(null);
	const suggested = $derived(handleFromName(name));
	const handle = $derived(picked === null ? suggested : cleanHandle(picked));
	let password = $state('');

	let busy = $state<'join' | 'skip' | 'open' | ''>('');
	let crowded = $state(false);
	let slow = $state(false);
	/** The community does not answer, or not yet. It goes away by itself. */
	let away = $state<Problem | null>(null);
	/** What came of pressing a button. It stays until somebody does something about it. */
	let problem = $state<Problem | null>(null);
	const at = $derived(!problem ? '' : /_name/.test(problem.text) ? 'name' : /_handle/.test(problem.text) ? 'handle' : /_password/.test(problem.text) ? 'password' : 'form');
	/** How much of the app has arrived, 0 to 1. */
	const arrived = writable(0);
	let header = $state<HTMLElement>();
	let bringing: Promise<void> | null = null;
	let reached: Promise<void> | null = null;
	let looking: Promise<void> | null = null;

	const plain = $derived(server.startsWith('http:'));
	const host = $derived(server && new URL(server).host);
	/** What this device remembers it as, for when the community is off and can't say so itself. */
	const remembered = $derived($savedServers.find(({ url }) => url === server)?.effectiveName);
	/** A place from another house shows no address, and anybody can call theirs as they like. */
	const sameName = $derived(far && face?.name ? namedLike($savedServers, face.name, server) : false);
	const me = $derived(name.trim() || (server && getStoredUsername(server)) || '');

	onMount(() => {
		void initializeTheme(false);
		inApp = isDesktopTauri();
		// The app brings a pasted link along, because its own address is no server's. In a browser an
		// invitation counts only on the page of the server it is for: the address bar says whose it is.
		const ticket = isTauriRuntime() && new URLSearchParams(location.hash.slice(1)).get('ticket');
		try { invitation = parseInvitation(ticket || location.href); }
		catch (cause) { if (location.hash.length > 1) problem = plainProblem(cause, 'join_page.problem_link'); }
		// Admission secrets belong in memory, never browser history or request URLs.
		history.replaceState(history.state, '', location.pathname + location.search);
		server = invitation ? invitation.server : inApp ? '' : location.origin;
		face = faceOnThisPage(server);
		look();
		void begin();
		const again = setInterval(() => { if (away && (!busy || view === 'in')) void reach().catch(() => {}); }, 8000);
		return () => {
			gone = true;
			clearInterval(again);
			// The invitation's way in took the place of another one: the next page starts afresh, with its own.
			if (far && view !== 'in') location.reload();
		};
	});
	async function begin() {
		if (isTauriRuntime() && server) await readStoredSignIn(server);
		// Without the link there is no form. Whoever has used it already is still signed in here.
		const member = !!server && !!getAuthToken(server) && !!getStoredUsername(server) && !isTemporaryGuestSession(server);
		view = member ? 'known' : invitation ? 'form' : 'lost';
		if (view === 'lost') return;
		if (invitation?.door) {
			if (!inApp) { problem = { text: 'join_page.problem_needs_app' }; view = 'lost'; return; }
			far = (await import('$lib/hosting/fromAfar')).comeFromAfar(invitation.door);
		}
		if (view === 'form') {
			try { name = localStorage.getItem(TYPED) ?? ''; } catch { /* then it starts empty */ }
			if (matchMedia('(pointer: fine)').matches) void focus('name');
		} else { window.__wabiFetchAtOnce?.(); void bring(); } // they come to go in
		if (!far) void wonder();
		void reach().catch(() => {});
	}

	let wondering = false;
	/**
	 * Does this link still let anybody in? Said before somebody has typed a name and a password for nothing.
	 * Once: every question counts as an opening in the owner's list.
	 */
	async function wonder(): Promise<void> {
		if (standing || wondering || !invitation || view !== 'form' || !server) return;
		wondering = true;
		const said = await askAboutInvitation(server, invitation.token);
		wondering = false;
		standing = said;
		// Whoever has pressed Join already gets that answer instead.
		if (gone || !said || said.state === 'waiting' || view !== 'form' || busy || made || returning) return;
		problem = null;
		view = 'ended';
		await tick();
		header?.focus();
	}
	const ended = $derived(!standing ? '' : standing.state === 'ran_out' && standing.ranOutAt
		? $_('join_page.ended_ran_out', { values: { day: new Date(standing.ranOutAt).toLocaleDateString($currentLocale ?? undefined, { dateStyle: 'long' }) } })
		: $_(standing.state === 'used' ? 'join_page.ended_used' : standing.state === 'taken_back' ? 'join_page.ended_taken_back' : standing.state === 'closed' ? 'join_page.problem_closed' : 'join_page.ended_unknown'));

	/** What the place is called and looks like. Until somebody says so, it is called by its address. */
	function look() {
		if (!face && server) looking ??= askForFace(server).then((shown) => { face = shown; }, () => { looking = null; });
	}
	/** Over the way from another house nobody has to be in the same Wi-Fi. */
	function explain(cause: unknown, otherwise: string): Problem {
		const why = plainProblem(cause, otherwise);
		return far ? far.plainly(why) : why;
	}
	/** Is anybody there? Asked while somebody types, so it costs no waiting afterwards. */
	function reach(): Promise<void> {
		reached ??= (async () => {
			if (far) server = await far.arrive();
			else await checkCommunityForJoin(server);
		})().then(() => { away = null; look(); void wonder(); }, (cause) => {
			reached = null; away = explain(cause, 'join_page.problem_unreachable');
			throw cause;
		});
		return reached;
	}
	/** The room they write in while the app is still coming (lib/firstRoom). Only on the page the server itself
	 *  sent: the desktop app has everything on the device already. Without it they wait for the app. */
	const roomHere = () => inApp || isTauriRuntime() || server !== location.origin ? null : bringRoom();
	let small: ReturnType<typeof roomHere> | undefined;
	/** The app's own files take most of the time on a weak signal: they come while somebody types. */
	function bring(): Promise<void> {
		bringing ??= bringApp((share) => arrived.update((before) => Math.max(before, share)), () => checkCommunityForJoin(server).then(() => true, () => false)); // never back, also when a file got lost
		return bringing;
	}
	async function focus(field: string) { await tick(); document.getElementById(`new-${field}`)?.focus(); }

	function nameIsDone() { if (!returning && name.trim() && !suggested && picked === null) picked = spareHandle(); }
	function pickHandle() { picked = suggested || spareHandle(); void focus('handle'); }
	/** "Next" on a phone's keyboard is the way to the next field, not a try to join. */
	function next(event: KeyboardEvent) {
		if (event.key !== 'Enter' || event.isComposing || password || !name.trim()) return;
		event.preventDefault();
		nameIsDone();
		void focus(picked !== null && (event.target as HTMLElement).id === 'new-name' ? 'handle' : 'password');
	}
	function typed(event: Event) {
		if (problem && (event.target as HTMLElement).id === `new-${at}`) problem = null;
		try { localStorage.setItem(TYPED, name); } catch { /* then it is typed again next time */ }
	}

	function wrong(): Problem | null {
		if (!name.trim()) return { text: 'join_page.problem_name_missing' };
		if (returning) return password ? null : { text: 'join_page.problem_password_missing' };
		if (!HANDLE_RULE.test(handle)) return { text: 'join_page.problem_handle' };
		return password.length < 8 ? { text: 'join_page.problem_password_short' } : null;
	}
	async function refuse(why: Problem) {
		problem = why;
		if (why.text === 'join_page.problem_handle_taken') picked = spareHandle(handle);
		else if (at === 'handle' && picked === null) picked = spareHandle();
		if (at !== 'form') await focus(at);
	}
	async function run(button: typeof busy, action: () => Promise<void>) {
		if (busy) return;
		busy = button; problem = null;
		const patience = setTimeout(() => { slow = true; }, 8000);
		let why: Problem | null = null;
		try { await reach(); await action(); }
		catch (cause) { if (!away) why = explain(cause, 'join_page.problem_unknown'); }
		clearTimeout(patience);
		busy = ''; crowded = slow = false;
		if (why) await refuse(why);
	}
	async function accept(skip: boolean) {
		nameIsDone();
		const missing = wrong();
		if (missing) return refuse(missing);
		window.__wabiFetchAtOnce?.(0); // the account first, then the room
		await run(skip ? 'skip' : 'join', async () => {
			if (far && !made && !sameName) {
				// The name may have come late, or be another one now. Nothing is sent before they have seen what it means.
				await askForFace(server).then((shown) => { face = shown; }, () => {});
				if (sameName) { header?.focus(); return; }
			}
			join ??= joiningWith({ server, token: invitation!.token });
			let account = made ?? await (returning && far ? far.signIn(name.trim(), password) : join({ username: name.trim(), handle, password }, () => { crowded = true; })).catch((cause) => {
				if (cause instanceof MadeBefore) ({ username: name, handle: picked, password } = cause.person);
				throw cause;
			});
			if (far) {
				made = account;
				const username = account.user.username;
				const home = await far.moveIn(account, () => far!.signIn(username, password)).catch((cause) => {
					// The account is there, so nobody should think that joining failed.
					const why = explain(cause, 'join_page.problem_almost');
					throw new PlainProblem(/_unreachable|_no_way/.test(why.text) ? 'join_page.problem_almost' : why.text, why.detail);
				});
				({ server, account } = home);
			}
			if (gone) return;
			useCommunityAccount(server, account, far ? face?.name || $_('join_page.friends_place') : undefined);
			handOverStaffReset(server, account);
			name = account.user.username;
			password = '';
			try { localStorage.removeItem(TYPED); } catch { /* it was never there */ }
			await goIn(returning ? undefined : () => skipWelcome(server, skip));
		});
		if (view === 'form') window.__wabiFetchAtOnce?.(1); // not in yet: the app goes on coming while they change something
	}
	/** Leaving at once would throw away what is on its way, so the app opens when all of it is here. */
	async function goIn(also?: () => Promise<Room | null>) {
		view = 'in';
		await tick();
		header?.focus(); // the pressed button is gone; whoever listens hears where they are
		let room: Room | null = null;
		const asked = also?.().then((open) => { room = open; return true; }, () => false);
		// The app's files stand still meanwhile, so the small room's do not get for ever.
		// On a good line the app is here by now. Then it opens, without a small room that is gone in a second.
		const opens = await asked && room && $arrived < 1 && await Promise.race([small, new Promise<null>((resolve) => setTimeout(resolve, 15_000, null))]);
		if (opens && room) return opens.openFirstRoom(server, room, face?.name || host, me, arrived, bring);
		window.__wabiFetchAtOnce?.();
		await bring();
		// Leaving while nobody answers would end on the browser's own error page.
		for (reached = null; !gone && !await reach().then(() => true, () => false);) await new Promise((resolve) => setTimeout(resolve, 3000));
		// The signal was gone when it asked. A second no, and the Welcome page comes first.
		if (also && !await asked) await also().catch(() => {});
		if (gone) return;
		try { sessionStorage.setItem(JOINED, '1'); } catch { /* then it starts like any other time */ }
		await openCommunity(server, true);
	}
	/** Through the door for invitations the sign-in page of the place does not open, so it happens here. */
	function toReturn() { returning = !returning; picked = null; problem = null; void focus('name'); }
	/** Under this account or another one, but never as whoever was here before. */
	async function signIn() {
		if (isTauriRuntime()) await readStoredSignIn(server);
		leaveCommunityAccount(server);
		await openCommunity(server);
	}
</script>

<svelte:head><title>{$_('join_page.title')}</title><meta name="referrer" content="no-referrer" /><meta name="robots" content="noindex" /></svelte:head>

{#snippet trouble()}
	{@const why = problem ?? away}
	{#if why}
		<div class="w-notice" role="alert"><Icon name="alert" /><div>
			<p class="w-notice__text">{$_(why.text)}</p>
			{#if why.detail}<p class="w-notice__text host-detail">{why.detail}</p>{/if}
		</div></div>
	{/if}
{/snippet}
<!-- Below a field stands either what is wrong with it or what to know about it. -->
{#snippet foot(field: string, hint: Snippet)}
	<p class="w-field-foot" id="new-{field}-foot">
		{#if problem && at === field}<span class="w-field-error" role="alert"><Icon name="alert" />{$_(problem.text)}</span>
		{:else}<span class="w-field-hint">{@render hint()}</span>{/if}
	</p>
{/snippet}
{#snippet nameHint()}
	{#if returning}{$_('join_page.returning_hint')}
	{:else if picked === null && handle}{$_('join_page.handle_line', { values: { handle: `@${handle}` } })} <button type="button" class="text-link" disabled={!!busy || !!made} onclick={pickHandle}>{$_('join_page.handle_pick')}</button>
	{:else}{$_('join_page.name_hint')}{/if}
{/snippet}
{#snippet handleHint()}{$_('join_page.handle_hint')}{/snippet}
{#snippet passwordHint()}{$_(plain && !far ? 'join_page.password_hint_http' : 'join_page.password_hint')}{/snippet}

<main class="desktop-communities one-thing">
	<header bind:this={header} tabindex="-1">
		<div class="one-thing__top">
			{#if face?.picture}<img class="community-face" src={face.picture} alt="" use:inkLogo onerror={() => { if (face) face.picture = ''; }} />
			{:else if face?.name}<span class="community-face" aria-hidden="true">{Array.from(face.name)[0].toLocaleUpperCase()}</span>{/if}
			<select class="w-field host-language" aria-label={$_('join_page.language')} value={$currentLocale} onchange={(event) => void setAppLocale(event.currentTarget.value)}>
				{#each languages as { code, label } (code)}<option value={code}>{label}</option>{/each}
			</select>
		</div>
		{#if view === 'ended'}
			{#if face?.name}<p>{$_('join_page.invited_to')}</p>{/if}
			<h1>{face?.name || $_('join_page.invited')}</h1>
			<div class="w-notice ended" role="alert"><Icon name="alert" /><div><p class="w-notice__title">{$_('join_page.wrong_title')}</p><p class="w-notice__text">{ended}</p></div></div>
		{:else if view === 'lost'}
			{#if face?.name}<p>{face.name}</p>{/if}
			<h1>{$_(problem ? 'join_page.wrong_title' : 'join_page.lost_title')}</h1>
			<p>{$_(problem?.text ?? 'join_page.lost_text')}</p>
		{:else if view}
			{#if view === 'in'}<p>{$_('join_page.you_are_in', { values: { name: me } })}</p>
			{:else if view === 'form' && face?.name}<p>{$_('join_page.invited_to')}</p>{/if}
			<h1>{face?.name || (view === 'form' ? $_('join_page.invited') : remembered || (far ? $_('join_page.friends_place') : host))}</h1>
			{#if view === 'form' && far}
				{#if sameName && face}<div class="w-notice new-place" role="status"><Icon name="alert" /><p class="w-notice__text">{$_('join_page.same_name', { values: { name: face.name } })}</p></div>
				{:else}<p class="new-place">{$_('join_page.new_place')}</p>{/if}
			{/if}
			{#if view === 'form' && !far && (server !== location.origin || !face?.name)}<p class="community-address">{host}</p>{/if}
		{/if}
	</header>

	{#if view === 'form'}
		<form novalidate onfocusin={() => { small ??= roomHere(); void bring(); }} oninput={typed} onsubmit={(event) => { event.preventDefault(); void accept(false); }}>
			{#if before}<p class="signs-out">{$_('join_page.signs_out', { values: { name: before } })}</p>{/if}
			<label class="w-label" for="new-name">{$_('join_page.name')}</label>
			<input class="w-field" id="new-name" bind:value={name} onblur={nameIsDone} onkeydown={next} disabled={!!busy || !!made} maxlength="32" autocomplete="nickname" autocapitalize="words" spellcheck="false" enterkeyhint="next" aria-invalid={at === 'name' || undefined} aria-describedby="new-name-foot" />
			{@render foot('name', nameHint)}
			{#if picked !== null}
				<label class="w-label" for="new-handle">{$_('login.field_handle')}</label>
				<span class="w-field"><span class="handle-prefix" aria-hidden="true">@</span><input id="new-handle" bind:value={picked} onkeydown={next} disabled={!!busy || !!made} maxlength="33" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="next" aria-invalid={at === 'handle' || undefined} aria-describedby="new-handle-foot" /></span>
				{@render foot('handle', handleHint)}
			{/if}
			<!-- What a password manager keeps as the name: the @name never changes and signs in as well. -->
			<input class="for-password-managers" type="text" name="username" autocomplete="username" value={handle} readonly tabindex="-1" aria-hidden="true" />
			<label class="w-label" for="new-password">{$_('login.auth.password_placeholder')}</label>
			<PasswordField id="new-password" bind:value={password} disabled={!!busy || !!made} autocomplete={returning ? 'current-password' : 'new-password'} enterkeyhint="go" invalid={at === 'password'} aria-describedby="new-password-foot" />
			{#if !returning || at === 'password'}{@render foot('password', passwordHint)}{/if}
			{#if !at || at === 'form'}{@render trouble()}{/if}
			<button class="w-btn w-btn--primary w-btn--lg" aria-busy={busy === 'join'} disabled={!!busy}><span class="w-btn__swap"><span>{$_(returning ? 'join_page.sign_in' : 'join_page.join')}</span><span>{$_('join_page.joining')}</span></span></button>
			<p class="w-field-hint waiting" role="status">{crowded ? $_('join_page.many_at_once') : slow ? $_('join_page.slow') : ''}</p>
		</form>
		{#if !returning}<GetOnWithIt does={$_('join_page.skips_welcome')} doing={$_('join_page.joining')} busy={busy === 'skip'} disabled={!!busy} onclick={() => void accept(true)} />{/if}
		{#if !made}<footer>{#if !returning}{$_('join_page.have_account')}{' '}{/if}<button type="button" class="text-link" disabled={!!busy} onclick={() => far ? toReturn() : void run('open', signIn)}>{$_(returning ? 'join_page.new_here' : 'join_page.sign_in')}</button></footer>{/if}
	{:else if view === 'ended'}
		{@render trouble()}
		<div class="actions"><button type="button" class="w-btn w-btn--lg" class:w-btn--primary={standing?.state === 'used'} disabled={!!busy} onclick={() => { if (far) { view = 'form'; toReturn(); } else void run('open', signIn); }}>{$_('join_page.sign_in')}</button></div>
	{:else if view === 'known'}
		<p>{$_('join_page.known', { values: { name: me } })}</p>
		{@render trouble()}
		<div class="actions">
			<button class="w-btn w-btn--primary w-btn--lg" disabled={!!busy} onclick={() => void run('open', () => goIn())}>{$_('join_page.go_in')}</button>
			{#if invitation}<button class="w-btn w-btn--quiet w-btn--lg" disabled={!!busy} onclick={() => { before = me; view = 'form'; void focus('name'); void wonder(); }}>{$_('join_page.somebody_else')}</button>{/if}
		</div>
	{:else if view === 'in'}
		<section class="arriving">
			{#if away}{@render trouble()}{:else}<p>{$_('join_page.app_loading')}</p>{/if}
			<div class="arrived" role="progressbar" aria-label={$_('join_page.app_loading')} aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round($arrived * 100)}><span style:width="{Math.max(4, $arrived * 100)}%"></span></div>
		</section>
	{/if}
	{#if inApp}<footer><a href="/host">{$_('join_page.my_communities')}</a></footer>{/if}
</main>
