<!--
	Everything about the place on this computer that somebody who only wants to talk never needs:
	stopping it, other ways in, copies, where the data lies.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { clearAuthToken, getAuthToken } from '$lib/authSession';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { restoreHostedSnapshot, saidAnywhere } from '$lib/desktopHostFlow';
	import { hostCommand, readStoredSignIn } from '$lib/desktopHosting';
	import { makeInvitation } from '$lib/hostInvites';
	import { _, currentLocale } from '$lib/i18n';
	import { rememberWay } from '$lib/invitationWay';
	import { asked as wished, newNumber, TIMES, type Made, type Time } from '$lib/invitations';
	import InviteCode from './InviteCode.svelte';
	import OwnerSignIn from './OwnerSignIn.svelte';
	import { PlainProblem, type Problem } from './plainProblem';
	import { hostState, type HostStatus } from './status';
	import Trouble from './Trouble.svelte';

	let { host = $bindable(), busy, slow, stopStarting, problem, run, enter, invite, invitations, openWifi, signIn }: {
		host: HostStatus; busy: boolean; slow: boolean; stopStarting: () => Promise<boolean>; problem: Problem | null;
		run: (action: () => Promise<void>) => Promise<void>;
		enter: () => void; invite: () => void; invitations: () => void; openWifi: () => void;
		signIn: (name: string, password: string) => Promise<void>;
	} = $props();

	let doing = $state('');
	/** What is going on starts the server too, and that can take long. */
	let starting = $state(false);
	/** A backup and a restore copy everything first, and a stop waits for that. */
	let copying = $state(false);
	let stopping = $state(false);
	let message = $state('');
	let asked = $state<'stop' | 'restart' | 'local' | 'away' | 'backup' | 'restore' | null>(null);
	let snapshot = $state('');
	let guestAddress = $state('');
	let time = $state<Time>('168');
	let made = $state<{ link: string; until: number | null } | null>(null);
	/** An answer that got lost brings the same link again, as long as it is the same wish. */
	let wish = { for: '', once: '' };
	let tooOld = $state(false);
	let fold = $state<'' | 'owner' | 'outside' | 'details'>('');
	let looked = $state(0);
	/** The server said that this sign-in is not the owner's, or too old. */
	let refused = $state(false);

	const life = $derived(hostState(host));
	const ready = $derived(host.ready && host.setupRequired === false);
	const ownerToken = $derived.by(() => { void looked; return host.localUrl ? getAuthToken(host.localUrl) : null; });
	/** Friends in other houses were let in once. */
	const anywhere = $derived(saidAnywhere(localStorage, host));
	const open = (which: typeof fold) => { fold = fold === which ? '' : which; };

	// Once, at the opening: read again after a restore, it would bring back the sign-in the restore has just ended.
	onMount(() => { if (host.localUrl) void readStoredSignIn(host.localUrl).then(() => looked++); });
	$effect(() => {
		// A browser counts to 24 days at most, and would call a longer wait over at once.
		const left = made?.until ? made.until - Date.now() : Infinity;
		if (left > 2 ** 31 - 1) return;
		const timer = setTimeout(() => { made = null; tooOld = true; }, left);
		return () => clearTimeout(timer);
	});
	async function work(what: string, action: () => Promise<void>) {
		doing = what;
		message = '';
		await run(action);
		doing = '';
		looked++;
	}
	const makeLink = () => work('host_page.busy_creating_invite', async () => {
		const server = guestAddress.trim();
		makeInvitation(server, 'a'.repeat(64)); // is this an address a friend can use at all?
		if (server.startsWith('http:') && host.sharing !== 'lan') throw new PlainProblem('host_page.err_enable_lan_addr');
		const here = host.localUrl ?? '';
		await readStoredSignIn(here);
		await ensureFreshAccessToken(here).catch(() => false);
		const token = getAuthToken(here);
		if (!token) { fold = 'owner'; throw new PlainProblem('host_page.owner_text'); }
		made = null;
		tooOld = false;
		if (wish.for !== time) wish = { for: time, once: newNumber() };
		const invitation = await hostCommand<Made>('host_invite', { token, invitation: wished({ whom: '', people: '1', time, once: wish.once }) }).catch((cause: unknown) => {
			if (!String(cause).includes('Owner access required')) throw cause;
			refused = true;
			fold = 'owner';
			throw new PlainProblem('host_page.problem_not_owner');
		});
		wish = { for: '', once: '' };
		// An address in the Wi-Fi can change, and the list knows the one of today.
		if (server.startsWith('https:')) rememberWay(localStorage, host, invitation.id, { address: server });
		made = { link: makeInvitation(server, invitation.token), until: invitation.forever ? null : invitation.expiresAt * 1000 };
	});
	async function byItself(event: Event & { currentTarget: HTMLInputElement }) {
		const box = event.currentTarget;
		await run(async () => { host = await hostCommand<HostStatus>('host_by_itself', { on: box.checked }); });
		box.checked = host.byItself;
	}
	async function confirmed() {
		const action = asked;
		asked = null;
		starting = action !== 'stop';
		copying = action === 'backup' || action === 'restore';
		stopping = false;
		await work('host_page.busy_updating', async () => {
			if (action === 'backup') host = await hostCommand<HostStatus>('host_backup', { confirm: true });
			else if (action === 'restore') { host = await restoreHostedSnapshot(hostCommand, snapshot, host.localUrl, clearAuthToken); made = null; fold = 'owner'; }
			else if (action === 'local' || action === 'away') { host = await hostCommand<HostStatus>('host_sharing', { lan: false, away: action === 'away', confirm: true }); made = null; }
			else if (action === 'stop') host = await hostCommand<HostStatus>('host_stop');
			else host = await hostCommand<HostStatus>('host_restart');
			// The copy is there, whatever went wrong after it.
			if (action === 'backup') message = 'host_page.msg_snapshot_saved';
			if (host.error) throw new Error(host.error);
			if (action === 'restore') message = 'host_page.msg_snapshot_restored';
		});
		starting = false;
		copying = false;
	}
	const stopIt = async () => { stopping = true; if (!(await stopStarting())) stopping = false; };
	/** Not one of the things that wait for each other: the app itself ends a start that is going on. */
	const quit = () => { stopping = true; doing = 'host_page.busy_quitting'; void hostCommand('host_quit').catch(() => (doing = '')); };
</script>

{#snippet disclosure(which: typeof fold, label: string)}
	<button type="button" class="w-disclosure" aria-expanded={fold === which} aria-controls={fold === which ? `fold-${which}` : undefined} onclick={() => open(which)}><Icon name="chevRight" size={16} />{label}</button>
{/snippet}

<header><h1 tabindex="-1">{$_('host_page.settings_title')}</h1><p>{host.communityName || $_('host_page.community_on_computer')}</p></header>
<Trouble {problem} />
<Trouble problem={host.olderFiles ? { text: 'host_page.older_files', detail: host.olderFiles } : null} />
{#if message}<div class="w-notice w-notice--info" role="status"><Icon name="info" /><p class="w-notice__text">{$_(message)}</p></div>{/if}
{#if doing}<p class="community-busy" role="status"><span class="w-loadline" aria-hidden="true"></span>{$_(doing)}…{#if copying && stopping}{' '}{$_('host_page.stop_after_copy')}{:else if slow && starting}{' '}{$_('host_page.start_takes')} <button type="button" class="text-link" onclick={stopIt}>{$_('host_page.stop')}</button>{/if}</p>{/if}

<section class="community-section" aria-labelledby="computer-title"><h2 id="computer-title">{$_('host_page.host_on_computer')}</h2>
	<p>{$_(life === 'failed' ? 'host_page.state_failed' : life === 'starting' ? 'host_page.state_starting' : life === 'stopped' ? 'host_page.state_closed' : host.sharing === 'lan' ? 'host_page.lan_enabled_desc' : host.sharing === 'away' ? (host.awayOff ? 'host_page.away_off_desc' : 'host_page.away_desc') : 'host_page.local_only_desc')}</p>
	<div class="row actions">
		<button class="w-btn w-btn--primary" disabled={busy} onclick={enter}>{$_('host_page.go_in')}</button>
		<button class="w-btn" disabled={busy || !host.running} onclick={() => (asked = 'stop')}>{$_('host_page.stop')}</button>
		<button class="w-btn" disabled={busy || !host.running} onclick={() => (asked = 'restart')}>{$_('host_page.restart')}</button>
		<button class="w-btn" onclick={quit}>{$_('host_page.quit_app')}</button>
	</div>
	<p class="small">{$_('host_page.close_window')} {$_('host_page.sleep_note')} {$_('host_page.quit_note')}</p>
</section>

<section class="community-section" aria-labelledby="sharing-title"><h2 id="sharing-title">{$_('host_page.access_title')}</h2>
	{#if anywhere}<label class="w-choice by-itself"><input type="checkbox" class="w-check" checked={host.byItself} disabled={busy} onchange={byItself} /><span>{$_('host_page.by_itself')}</span></label>{/if}
	{#if !ready}<p>{$_('host_page.settings_need_start')}</p>
	{:else}
		<div class="row actions">
			<button class="w-btn" disabled={busy} onclick={invite}>{$_('host_page.invite_friend')}</button>
			<button class="w-btn" disabled={busy} onclick={invitations}>{$_('invitations.all')}</button>
			<button class="w-btn" disabled={busy} onclick={() => host.sharing === 'lan' ? (asked = anywhere ? 'away' : 'local') : openWifi()}>{host.sharing === 'lan' ? $_('host_page.turn_off_lan') : $_('host_page.enable_lan')}</button>
			{#if anywhere && host.sharing !== 'local'}<button class="w-btn" disabled={busy} onclick={() => (asked = 'local')}>{$_('host_page.only_me')}</button>{/if}
		</div>
		{#if host.accessOff && !host.awayOff}<p>{$_('host_page.invite_switches_on')}</p>{/if}
		<p class="small">{$_('host_page.lan_warning')}</p>
		<form onsubmit={(event) => { event.preventDefault(); void makeLink(); }}>
			<label class="w-label" for="share-address">{$_('host_page.guest_address')}</label><input class="w-field" id="share-address" type="url" bind:value={guestAddress} disabled={busy} required placeholder="https://" autocomplete="off" />
			<p class="small">{$_('host_page.guest_hint')}</p>
			<label class="w-label" for="expiry">{$_('invitations.how_long')}</label><select class="w-field" id="expiry" bind:value={time} disabled={busy}>{#each TIMES as one (one)}<option value={one}>{$_(`invitations.time_${one}`)}</option>{/each}</select>
			<div class="actions"><button class="w-btn" disabled={busy}>{$_('host_page.create_one_use')}</button></div>
		</form>
		{#if tooOld}<p role="status">{$_('host_page.code_too_old')}</p>{/if}
		{#if made}<InviteCode link={made.link} /><p class="small">{made.until ? $_('host_page.code_until', { values: { time: new Date(made.until).toLocaleString($currentLocale ?? undefined) } }) : $_('invitations.forever')}</p>{/if}
		{#if !ownerToken || refused}
			{@render disclosure('owner', $_('host_page.signin_summary'))}
			{#if fold === 'owner'}<div class="w-disclosure__body" id="fold-owner"><OwnerSignIn disabled={busy} onsubmit={async (name, password) => { await run(async () => { await signIn(name, password); refused = false; }); looked++; }} /></div>{/if}
		{/if}
	{/if}
	{@render disclosure('outside', $_('host_page.connect_title'))}
	{#if fold === 'outside'}<div class="w-disclosure__body" id="fold-outside"><p>{$_('host_page.connect_1')}</p><p>{$_('host_page.connect_2')}</p><p>{$_('host_page.connect_3')}</p></div>{/if}
</section>

<section class="community-section" aria-labelledby="data-title"><h2 id="data-title">{$_('host_page.data_title')}</h2><p>{$_('host_page.data_accounts')}</p><code>{host.dataDirectory}</code>
	<div class="row actions">
		<button class="w-btn" disabled={busy} onclick={() => work('host_page.busy_opening_folder', async () => { await hostCommand('host_open_folder'); })}>{$_('host_page.open_folder')}</button>
		<button class="w-btn" disabled={busy} onclick={() => (asked = 'backup')}>{$_('host_page.backup')}</button>
	</div>
	<p class="small">{$_('host_page.backup_note')} {$_('host_page.recovery_1')} <strong>{$_('host_page.stop')}</strong>{$_('host_page.recovery_2')} <strong>{$_('host_page.recovery_3')}</strong> {$_('host_page.recovery_4')} <code>host.json</code>, <code>data</code> {$_('host_page.and')} <code>backups</code>. {$_('host_page.snapshot_note')}</p>
	{#if host.backupIds.length}
		<label class="w-label" for="snapshot">{$_('host_page.saved_snapshots')}</label><select class="w-field" id="snapshot" bind:value={snapshot}><option value="">{$_('host_page.choose_snapshot')}</option>{#each host.backupIds as id (id)}<option value={id}>{id}</option>{/each}</select>
		<div class="actions"><button class="w-btn" disabled={busy || !snapshot} onclick={() => (asked = 'restore')}>{$_('host_page.restore_snapshot')}</button></div><p class="small">{$_('host_page.restore_note')}</p>
	{/if}
	{@render disclosure('details', $_('host_page.connection_details'))}
	{#if fold === 'details'}<div class="w-disclosure__body" id="fold-details"><p>{$_('host_page.address_here')} <code>{host.localUrl || $_('host_page.assigned_when_started')}</code></p><p>{$_('host_page.server_identity')} <code>{host.serverId || $_('host_page.created_first_start')}</code></p><p>{$_('host_page.logs')} <code>{host.logDirectory}</code></p><p>{$_('host_page.build')} <code>{host.buildRevision}</code>{host.testBuild ? ` · ${$_('host_page.isolated_test')}` : ''}</p></div>{/if}
</section>

{#if asked}
	<BaseModal isOpen onClose={() => (asked = null)} showCloseButton={false} title={asked === 'restore' ? $_('host_page.modal_restore') : $_('host_page.modal_pause')}>
		<div class="confirmation">
			<p>{asked === 'restore' ? $_('host_page.confirm_restore') : asked === 'backup' ? $_('host_page.confirm_backup') : asked === 'stop' ? $_('host_page.confirm_stop') : $_('host_page.confirm_restart')}</p>
			<div class="row actions"><button class="w-btn w-btn--primary" onclick={confirmed}>{$_('host_page.continue')}</button><button class="w-btn" onclick={() => (asked = null)}>{$_('host_page.cancel')}</button></div>
		</div>
	</BaseModal>
{/if}
