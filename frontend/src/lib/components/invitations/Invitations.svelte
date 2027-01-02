<!--
	All invitations of a server, for its owner: who each link was for, whether it was used and by whom, and
	what can still be done with it. The same list stands in Settings › Admin › Who can join, behind
	"Invite a friend" and on the hosting page. `way` knows how a link leads here from outside.
-->
<script lang="ts">
	import { onMount, type Component } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { personById } from '$lib/callPeople';
	import { copyToClipboard } from '$lib/shareToChannel';
	import { changeOne, invitationProblem, listInvitations, newNumber, removeOne, secretAgain, sorted, takeBack, type Change, type Invitation, type InvitationList, type Made, type Wish } from '$lib/invitations';
	import { ownPlaceProblem, type Terms, type ToSend, type Way } from '$lib/invitationWay';
	import { currentUser, serverMembers, users } from '$lib/presenceIdentity';
	import type { User } from '$lib/socket-types';
	import { listedRoles, refreshRoleHolders } from '$lib/serverRoles';
	import InviteCode from '$lib/hosting/InviteCode.svelte';
	import Icon from '../ui/Icon.svelte';
	import InvitationForm from './InvitationForm.svelte';
	import InvitationRow from './InvitationRow.svelte';

	let { server, way, making = false, scan = $_('invitations.scan'), cards = true, own = false }: {
		server: string;
		way: Way;
		/** The form stands open: somebody came to invite. */
		making?: boolean;
		/** What to say above the picture for a phone's camera. */
		scan?: string;
		/** The app itself is around this list, so a name can open a card. */
		cards?: boolean;
		/** The place on this computer: whoever asks opens it first, and the page around this list says so. */
		own?: boolean;
	} = $props();

	/** How often to look whether somebody came. Small and seldom, for a weak signal. */
	const AGAIN = 30_000;

	let list = $state.raw<InvitationList | null>(null);
	let failed = $state('');
	let problem = $state('');
	let busy = $state(false);
	// svelte-ignore state_referenced_locally
	let form = $state(making);
	let ended = $state(false);
	/** What was just made, until it is put away. */
	let made = $state.raw<{ id: string; name: string; send: ToSend }[]>([]);
	/** What was asked for and not made, and why. */
	let missing = $state.raw<{ wishes: Wish[]; why: string } | null>(null);
	let shown = $state.raw<{ id: string; send: ToSend } | null>(null);
	let copied = $state('');

	const parts = $derived(list ? sorted(list.invitations) : { living: [], ended: [] });
	const closed = $derived(list?.joiningClosed === true);

	let looks = 0;
	async function look(): Promise<void> {
		const mine = ++looks;
		try {
			const found = await listInvitations(server);
			if (mine !== looks) return;
			list = found;
			failed = '';
			way.keep?.(found.invitations);
		} catch (cause) {
			if (mine !== looks) return;
			const why = invitationProblem(cause, 'invitations.problem_list');
			// A list that is there stays; the next look may work again.
			if (!list) failed = why;
		}
	}
	onMount(() => {
		if (cards) void refreshRoleHolders();
		void look();
		const again = () => { if (!document.hidden && !busy) void look(); };
		const timer = setInterval(again, AGAIN);
		document.addEventListener('visibilitychange', again);
		return () => { looks++; clearInterval(timer); document.removeEventListener('visibilitychange', again); };
	});

	/** One thing at a time; afterwards the list says what is so. False: it did not work. */
	async function run(action: () => Promise<unknown>, otherwise?: string): Promise<boolean> {
		if (busy) return false;
		busy = true;
		problem = '';
		let worked = true;
		try { await action(); } catch (cause) { problem = invitationProblem(ownPlaceProblem(cause), otherwise); worked = false; }
		await look();
		busy = false;
		return worked;
	}

	const roleName = (id: string | undefined) => $listedRoles.find((role) => role.id === id)?.name ?? '';
	/** The number of each wish that got no answer: pressed again, it brings the same link and not a second one. */
	const numbers = new Map<string, string>();
	async function make(wishes: Wish[], more = false) {
		if (busy) return;
		busy = true;
		problem = '';
		shown = null;
		copied = '';
		const ready = more ? [...made] : [];
		const failed: Wish[] = [];
		let why = '';
		for (const wish of wishes) {
			const key = JSON.stringify(wish);
			if (!numbers.has(key)) numbers.set(key, newNumber());
			try {
				const one = await way.make({ ...wish, once: numbers.get(key) });
				numbers.delete(key);
				const send = way.write(one, termsOf(one));
				if (send) ready.push({ id: one.id, name: roleName(wish.roleId) || wish.whom, send });
			} catch (cause) {
				failed.push(wish);
				why ||= invitationProblem(ownPlaceProblem(cause), 'invitations.problem_make');
			}
		}
		made = ready;
		missing = failed.length && made.length ? { wishes: failed, why } : null;
		if (made.length) form = false;
		else problem = why;
		await look();
		busy = false;
	}
	/** The button stood at the end of the form, so on a small screen what is ready now would lie above what one sees. */
	function inSight(heading: HTMLElement) {
		heading.focus({ preventScroll: true });
		heading.scrollIntoView({ block: 'nearest' });
	}
	const termsOf = (one: Made | Invitation): Terms => 'token' in one
		? { until: one.forever ? null : one.expiresAt * 1000, places: one.noLimit ? null : one.uses }
		: { until: one.until, places: one.places === null ? null : one.places - one.used };

	/** The server makes the same link again. */
	async function again(one: Invitation): Promise<ToSend> {
		const send = way.write({ id: one.id, token: await secretAgain(server, one.id) } as Made, termsOf(one));
		if (!send) throw new Error('No way in');
		return send;
	}
	async function copy(one: Invitation): Promise<void> {
		copied = '';
		problem = '';
		if (busy) return;
		busy = true;
		try {
			const send = shown?.id === one.id ? shown.send : await again(one);
			try { await copyToClipboard(send.message || send.link); copied = one.id; }
			// Then it stands open, to be marked and copied by hand.
			catch { shown = { id: one.id, send }; made = []; problem = 'invitations.copy_by_hand'; }
		} catch (cause) { problem = invitationProblem(cause); }
		busy = false;
	}
	async function show(one: Invitation): Promise<void> {
		if (shown?.id === one.id) { shown = null; return; }
		if (busy) return;
		busy = true;
		problem = '';
		try { shown = { id: one.id, send: await again(one) }; made = []; }
		catch (cause) { problem = invitationProblem(cause); }
		busy = false;
	}
	function gone(id: string) {
		if (shown?.id === id) shown = null;
		made = made.filter((one) => one.id !== id);
	}
	const change = (one: Invitation, what: Change) => run(async () => { await changeOne(server, one.id, what); if (shown?.id === one.id) shown = null; });
	const noCopy = (one: Invitation): string => one.copy !== 'ready' ? $_(`invitations.copy_${one.copy}`)
		: !way.works ? '' : way.write({ id: one.id, token: '0'.repeat(64) } as Made, termsOf(one)) ? '' : $_('invitations.copy_elsewhere');
	async function copyAll() {
		try { await copyToClipboard(made.map(({ name, send }) => `${name}: ${send.message || send.link}`).join('\n\n')); copied = 'all'; }
		catch { problem = 'invitations.copy_by_hand'; }
	}
	async function copyMade(id: string, send: ToSend) {
		try { await copyToClipboard(send.message || send.link); copied = `made-${id}`; }
		catch { problem = 'invitations.copy_by_hand'; }
	}

	// ---------- who joined ----------
	let Card = $state.raw<Component<{ user: User | null; isOpen: boolean; anchorElement: HTMLElement | null; isOwnProfile: boolean }> | null>(null);
	let person = $state.raw<User | null>(null);
	let anchor = $state.raw<HTMLElement | null>(null);
	let open = $state(false);
	const everybody = $derived(cards ? [...($currentUser ? [$currentUser] : []), ...$users, ...$serverMembers] : []);
	const hasCard = (userId: number) => !!personById(everybody, `user-${userId}`);
	async function meet(userId: number, at: HTMLElement) {
		Card ??= (await import('../UserPopout.svelte')).default as unknown as typeof Card;
		person = personById(everybody, `user-${userId}`) ?? null;
		anchor = at;
		open = !!person;
	}
</script>

{#snippet rows(all: Invitation[])}
	<ul>
		{#each all as one (one.id)}
			<InvitationRow
				{one} {busy} {scan} {hasCard} noCopy={noCopy(one)} copied={copied === one.id} shown={shown?.id === one.id ? shown.send : null}
				oncopy={() => void copy(one)} onshow={() => void show(one)} onchange={(what) => change(one, what)} onperson={meet}
				ontakeback={() => { gone(one.id); void run(() => takeBack(server, one.id)); }}
				onremove={() => void run(() => removeOne(server, one.id))}
			/>
		{/each}
	</ul>
{/snippet}

<div class="invitations" aria-busy={busy}>
	{#if !way.works}{#if !own}<p class="hint">{$_('ast.invite_link_address', { values: { address: server } })}</p>{/if}
	{:else if closed}<div class="w-notice" role="status"><Icon name="lock" /><p class="w-notice__text">{$_('invitations.closed')}</p></div>
	{:else if made.length}
		<section class="ready" aria-label={$_('invitations.ready')}>
			<h4 tabindex="-1" use:inSight>{$_('invitations.ready')}</h4>
			{#if made.length === 1}<InviteCode link={made[0].send.link} message={made[0].send.message} first {scan} />
			{:else}
				<ul class="several">
					{#each made as { id, name, send } (id)}
						<li><span>{name}</span><input class="w-field" readonly value={send.link || send.message} aria-label={$_('invitations.link_for', { values: { name } })} onfocus={(event) => event.currentTarget.select()} /><button type="button" class="w-btn w-btn--sm" onclick={() => void copyMade(id, send)}>{$_(copied === `made-${id}` ? 'host_page.copied' : 'ast.invite_link_copy')}</button></li>
					{/each}
				</ul>
				<button type="button" class="w-btn w-btn--sm" onclick={() => void copyAll()}>{$_(copied === 'all' ? 'host_page.copied' : 'invitations.copy_all')}</button>
			{/if}
			{#if missing}
				{@const names = new Intl.ListFormat($currentLocale ?? 'en').format(missing.wishes.map((wish) => roleName(wish.roleId) || wish.whom))}
				<div class="w-notice" role="alert"><Icon name="alert" /><div><p class="w-notice__text">{$_('invitations.missing', { values: { names, why: $_(missing.why) } })}</p><button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={() => void make(missing!.wishes, true)}>{$_('invitations.make_missing')}</button></div></div>
			{/if}
			<p class="hint">{$_('invitations.ready_hint')}</p>
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => { made = []; missing = null; }}>{$_('invitations.done')}</button>
		</section>
	{:else if form}<InvitationForm {busy} ahead={list?.ahead} onmake={(wishes) => void make(wishes)} />
	{:else}<button type="button" class="w-btn" onclick={() => (form = true)}><Icon name="plus" size={16} />{$_('invitations.new')}</button>{/if}

	{#if problem}<p class="problem" role="alert">{$_(problem)}</p>{/if}
	{#if failed}
		<div class="w-notice" role="alert"><Icon name="alert" /><div><p class="w-notice__text">{$_(failed)}</p><button type="button" class="w-btn w-btn--sm" onclick={() => void look()}>{$_('common.retry')}</button></div></div>
	{:else if !list}<p class="hint" role="status">{$_('common.loading')}</p>
	{:else}
		{#if list.notesUnreadable}<div class="w-notice" role="status"><Icon name="alert" /><p class="w-notice__text">{$_('invitations.notes_unreadable')}</p></div>{/if}
		{#if parts.living.length}{@render rows(parts.living)}
		{:else}<p class="hint">{$_(parts.ended.length ? 'invitations.none_waiting' : 'invitations.none')}</p>{/if}
		{#if parts.ended.length}
			<button type="button" class="w-disclosure" aria-expanded={ended} onclick={() => (ended = !ended)}><Icon name="chevRight" size={16} />{$_('invitations.ended', { values: { count: parts.ended.length } })}</button>
			{#if ended}{@render rows(parts.ended)}{/if}
		{/if}
		{#if list.invitations.length}<p class="hint">{$_('invitations.counting')}</p>{/if}
	{/if}
</div>
<!-- The card lies over a window of its own: Escape is for the card first. -->
<svelte:window onkeydowncapture={(event) => { if (!open || event.key !== 'Escape') return; event.preventDefault(); event.stopImmediatePropagation(); open = false; anchor?.focus(); }} />
{#if Card && open}<Card user={person} bind:isOpen={open} anchorElement={anchor} isOwnProfile={person?.dbUserId === $currentUser?.dbUserId} />{/if}

<style>
	.invitations { display: grid; gap: 14px; min-width: 0; }
	.invitations > :global(.w-btn) { justify-self: start; }
	ul { margin: 0; padding: 0; border-top: var(--w-bw) solid var(--w-line); list-style: none; }
	h4 { margin: 0; color: var(--w-text); font: var(--w-t-label); }
	/* A browser holds what one sees in its place when something grows above it. Here that is the link, not the list. */
	.ready ~ :global(*) { overflow-anchor: none; }
	.ready h4 { outline: none; scroll-margin-top: 16px; }
	.hint, .problem { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.problem { color: var(--w-danger); }
	.ready { display: grid; gap: 12px; justify-items: start; }
	.ready > :global(.invite-code) { width: min(100%, 420px); }
	.several { display: grid; gap: 6px; width: 100%; border: 0; }
	.several li { display: grid; grid-template-columns: minmax(72px, 140px) minmax(0, 1fr) auto; align-items: center; gap: 8px; }
	.several span { overflow-wrap: anywhere; }
	@media (max-width: 650px) { .several li { grid-template-columns: minmax(0, 1fr) auto; } .several input { grid-column: 1 / -1; grid-row: 2; } }
</style>
