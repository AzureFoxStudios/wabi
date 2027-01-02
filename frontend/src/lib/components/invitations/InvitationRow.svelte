<!-- One invitation in the owner's list: where it stands, who came in with it, and what can still be done. -->
<script lang="ts">
	import { _, currentLocale } from '$lib/i18n';
	import { thing, type Thing } from '$lib/context-menu/thing';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';
	import { confirmAction } from '$lib/confirm';
	import { titleOf, type Change, type Invitation } from '$lib/invitations';
	import type { ToSend } from '$lib/invitationWay';
	import { listedRoles } from '$lib/serverRoles';
	import InviteCode from '$lib/hosting/InviteCode.svelte';
	import InvitationChange from './InvitationChange.svelte';

	let { one, busy, copied, shown, scan, noCopy, hasCard, oncopy, onshow, onchange, ontakeback, onremove, onperson }: {
		one: Invitation;
		busy: boolean;
		/** Its link lies in the clipboard. */
		copied: boolean;
		/** What to send, while it stands open. */
		shown: ToSend | null;
		scan?: string;
		/** Why it can't be copied again, or ''. */
		noCopy: string;
		/** Whether this person's card can be opened here. */
		hasCard: (userId: number) => boolean;
		oncopy: () => void;
		onshow: () => void;
		onchange: (change: Change) => Promise<boolean>;
		ontakeback: () => void;
		onremove: () => void;
		onperson: (userId: number, anchor: HTMLElement) => void;
	} = $props();

	const uid = $props.id();
	/** A whole class stands behind one link: the first ones, and the rest on a press. */
	const FIRST = 12;
	let all = $state(false);
	let changing = $state(false);

	const day = (at: number, time = true) => new Date(at).toLocaleString($currentLocale ?? undefined, { dateStyle: 'medium', ...(time ? { timeStyle: 'short' } : {}) });
	const living = $derived(one.state === 'waiting');
	const name = $derived(titleOf(one, $_, (at) => day(at, false)));
	const role = $derived(one.roleId && !one.roleGone ? $listedRoles.find(({ id }) => id === one.roleId)?.name : undefined);
	const count = $derived(
		!living && one.used === 0 ? $_('invitations.joined_none')
			: one.places === null || (one.used === 0 && one.places === 1) ? $_('invitations.joined', { values: { count: one.used } })
			: $_('invitations.joined_of', { values: { used: one.used, places: one.places } })
	);
	const ends = $derived(
		one.state === 'taken_back' || one.state === 'used' ? '' : one.until === null ? $_('invitations.forever')
			: $_(one.state === 'ran_out' ? 'invitations.ran_out_at' : 'invitations.until', { values: { time: day(one.until) } })
	);
	const opened = $derived(
		one.opened === null ? '' : one.opened === 0 || one.lastOpenedAt === null ? $_(living ? 'invitations.opened_never' : 'invitations.opened_none')
			: $_('invitations.opened', { values: { count: one.opened, time: day(one.lastOpenedAt) } })
	);
	const people = $derived(one.joined ?? []);
	const visible = $derived(all ? people : people.slice(0, FIRST));

	const menu = $derived<Thing>({
		kind: 'invitation',
		title: name,
		actions: () => ({
			...(living ? {
				open: { run: onshow, label: $_(shown ? 'invitations.hide' : 'invitations.show'), icon: 'link', off: noCopy },
				share: { run: oncopy, label: $_('invitations.copy_again'), icon: 'copy', off: noCopy }
			} : {}),
			...(one.state === 'taken_back' ? {} : { edit: { run: () => { changing = true; }, label: $_(living ? 'invitations.change' : 'invitations.use_again') } }),
			remove: living
				? { run: ontakeback, label: $_('invitations.take_back'), ask: takingBack }
				: { run: onremove, label: $_('invitations.remove'), ask: removing }
		})
	});
	const takingBack = $derived({ title: $_('invitations.take_back_ask', { values: { name } }), body: $_('invitations.take_back_text'), confirm: $_('invitations.take_back') });
	const removing = $derived({ title: $_('invitations.remove_ask', { values: { name } }), body: $_('invitations.remove_text'), confirm: $_('invitations.remove') });
	async function asking(question: { title: string; body: string; confirm: string }, then: () => void) {
		if (await confirmAction({ ...question, cancel: $_('common.cancel'), danger: true })) then();
	}
	async function save(change: Change) { if (await onchange(change)) changing = false; }
</script>

<li class="invitation" use:thing={menu} data-state={one.state}>
	<div class="head">
		<p class="name" id="{uid}-name">{name}</p>
		{#if role}<span class="w-tag">{role}</span>{/if}
		<span class="w-tag state"><span class="w-dot {one.state === 'waiting' ? 'w-dot--ok' : one.state === 'used' ? 'w-dot--info' : 'w-dot--off'}" aria-hidden="true"></span>{$_(`invitations.state_${one.state}`)}</span>
		<ThingDots thing={menu} always />
	</div>
	<p class="facts">{[count, ends].filter(Boolean).join(' · ')}</p>
	{#if one.madeAt || opened}<p class="facts quiet">{[one.madeAt ? $_('invitations.made', { values: { time: day(one.madeAt) } }) : '', opened].filter(Boolean).join(' · ')}</p>{/if}
	{#if people.length || one.nameless}
		<p class="who"><span class="quiet">{$_('invitations.who_joined')}</span>
			{#each visible as person, index (index)}
				{#if person.name === null}<span class="quiet">{$_('invitations.deleted_account')}</span>
				{:else if hasCard(person.userId)}<button type="button" class="person" title={day(person.at)} onclick={(event) => onperson(person.userId, event.currentTarget)}>{person.name}</button>
				{:else}<span title={day(person.at)}>{person.name}</span>{/if}
			{/each}
			{#if people.length > visible.length}<button type="button" class="person" onclick={() => (all = true)}>{$_('invitations.and_more', { values: { count: people.length - visible.length } })}</button>{/if}
			{#if one.nameless}<span class="quiet">{$_('invitations.nameless', { values: { count: one.nameless } })}</span>{/if}
		</p>
	{/if}
	{#if one.roleGone && living}
		<p class="warning">{$_('invitations.role_gone')} <button type="button" class="person" disabled={busy} onclick={() => void onchange({ noRole: true })}>{$_('invitations.without_role')}</button></p>
	{/if}
	{#if living && noCopy}<p class="facts quiet">{noCopy}</p>{/if}
	<div class="buttons">
		{#if living && !noCopy}<button type="button" class="w-btn w-btn--sm" disabled={busy} aria-describedby="{uid}-name" onclick={oncopy}>{$_(copied ? 'host_page.copied' : 'invitations.copy_again')}</button>{/if}
		{#if one.state !== 'taken_back' && !changing}<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={busy} aria-describedby="{uid}-name" onclick={() => (changing = true)}>{$_(living ? 'invitations.change' : 'invitations.use_again')}</button>{/if}
		{#if living}<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={busy} aria-describedby="{uid}-name" onclick={() => asking(takingBack, ontakeback)}>{$_('invitations.take_back')}</button>
		{:else}<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={busy} aria-describedby="{uid}-name" onclick={() => asking(removing, onremove)}>{$_('invitations.remove')}</button>{/if}
	</div>
	{#if changing}<InvitationChange {one} {busy} onsave={save} oncancel={() => (changing = false)} />{/if}
	{#if shown && living}<div class="code"><InviteCode link={shown.link} message={shown.message} {scan} /></div>{/if}
</li>

<style>
	.invitation { display: grid; gap: 4px; padding: 14px 0; border-bottom: var(--w-bw) solid var(--w-line); }
	.head { display: flex; align-items: center; gap: 8px; min-width: 0; }
	.name { flex: 1; min-width: 0; margin: 0; overflow-wrap: anywhere; color: var(--w-text); font: var(--w-t-label); }
	.facts, .who, .warning { margin: 0; color: var(--w-text); font: var(--w-t-small); }
	.quiet { color: var(--w-mute); }
	.who { display: flex; flex-wrap: wrap; gap: 2px 10px; }
	.person { padding: 0; border: 0; background: none; color: var(--w-text); font: inherit; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
	.warning { color: var(--w-warn); }
	.buttons { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
	.code { max-width: 420px; margin-top: 12px; }
	@media (pointer: coarse) { .person { min-height: 32px; } }
</style>
