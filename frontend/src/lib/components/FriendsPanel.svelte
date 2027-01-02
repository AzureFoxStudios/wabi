<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { getAuthToken } from '$lib/authSession';
	import { confirmAction } from '$lib/confirm';
	import { currentUser, serverMembers, users } from '$lib/socket';
	import { listedMembers } from '$lib/guestMemberVisibility';
	import type { User } from '$lib/socket-types';
	import { buildDmDirectoryUsers } from '$lib/dmUserDirectory';
	import { mediaUrl } from '$lib/mediaUrl';
	import { inkFor } from '$lib/theme/identity';
	import ProfileName from './ProfileName.svelte';
	import ProfileMedia from './ProfileMedia.svelte';
	import Icon from './ui/Icon.svelte';
	import LoadLine from './ui/LoadLine.svelte';
	import type { FriendPerson } from '$lib/api/friends';
	import { canFriendUser, friendshipRelation } from '$lib/friendshipRelation';
	import { isGuestAccount } from '$lib/guestAccount';
	import {
		acceptFriendship,
		dismissFriendship,
		friendships,
		refreshFriendships,
		removeFriendship,
		requestFriendship,
		startFriendshipSync
	} from '$lib/friendships';

	interface Props {
		/** What the hub's own search field holds; it filters friends and members alike. */
		search?: string;
		onmessage: (person: User) => void;
	}
	let { search = '', onmessage }: Props = $props();

	/** One person on a row, wherever the record came from. */
	interface Row {
		name: string;
		color?: string | null;
		font?: User['usernameFont'];
		picture?: string | null;
		status?: string | null;
	}

	let pendingAction = $state('');
	let actionError = $state('');
	let actionNotice = $state('');

	onMount(startFriendshipSync);

	const canManageFriends = $derived(Boolean($currentUser?.dbUserId && getAuthToken()) && !isGuestAccount($currentUser));
	const discoverable = $derived(
		buildDmDirectoryUsers({ onlineUsers: $users, serverMembers: listedMembers($serverMembers), currentUser: $currentUser, searchQuery: search }).filter(
			(person) => canManageFriends && canFriendUser(person) && !['friend', 'incoming'].includes(friendshipRelation($friendships, person.dbUserId).kind)
		)
	);
	const visibleFriends = $derived($friendships.friends.filter((person) => matchesSearch(person, search)));
	/** Who is here now, with the status they show. The member list keeps one from before. */
	const hereNow = $derived(new Map($users.filter((person) => typeof person.dbUserId === 'number').map((person) => [person.dbUserId!, person.status])));
	const rosterById = $derived(
		new Map([...$serverMembers, ...$users].filter((person) => typeof person.dbUserId === 'number').map((person) => [person.dbUserId!, person] as const))
	);

	function matchesSearch(person: FriendPerson, queryText: string): boolean {
		const query = queryText.trim().toLowerCase();
		return !query || person.username.toLowerCase().includes(query) || (person.handle || '').toLowerCase().includes(query);
	}

	function rowOf(person: FriendPerson): Row {
		const known = rosterById.get(person.user_id);
		return {
			name: person.username,
			color: known?.color || person.color,
			font: known?.usernameFont,
			picture: known?.profilePicture || person.profile_picture,
			status: hereNow.get(person.user_id) ?? 'offline'
		};
	}

	function userFromPerson(person: FriendPerson): User {
		const known = rosterById.get(person.user_id);
		if (known) return known;
		return {
			id: `user-${person.user_id}`,
			dbUserId: person.user_id,
			username: person.username,
			handle: person.handle || undefined,
			profilePicture: person.profile_picture || undefined,
			color: person.color || '',
			status: person.status === 'active' || person.status === 'away' || person.status === 'busy' ? person.status : 'offline',
			isRegistered: true
		};
	}

	function statusLabel(status: string | null | undefined): string {
		if (status === 'active') return $_('user.status.online');
		if (status === 'away' || status === 'busy') return $_(`user.status.${status}`);
		return $_('user.status.offline');
	}

	async function runAction(key: string, action: () => Promise<void>, success: string) {
		if (pendingAction) return;
		pendingAction = key;
		actionError = '';
		actionNotice = '';
		try {
			await action();
			actionNotice = success;
		} catch (error) {
			actionError = error instanceof Error ? error.message : $_('friends.action_failed');
		} finally {
			pendingAction = '';
		}
	}

	async function confirmRemove(person: FriendPerson) {
		const agreed = await confirmAction({
			title: $_('friends.confirm_remove', { values: { name: person.username } }),
			confirm: $_('friends.remove'),
			cancel: $_('common.cancel'),
			danger: true
		});
		if (agreed) await runAction(`remove-${person.user_id}`, () => removeFriendship(person.user_id), $_('friends.removed'));
	}
</script>

{#snippet who(row: Row, second: string, presence = false)}
	<span class="friend-stamp" style={$inkFor(row.color)}>
		{#if row.picture}<ProfileMedia src={mediaUrl(row.picture)} decorative />{:else}{row.name[0]?.toUpperCase() || '?'}{/if}
		{#if presence && row.status && ['active', 'away', 'busy'].includes(row.status)}<i data-presence={row.status} aria-hidden="true"></i>{/if}
	</span>
	<span class="friend-who">
		<strong><ProfileName username={row.name} font={row.font} color={row.color ?? undefined} /></strong>
		<span>{second}</span>
	</span>
{/snippet}

{#snippet act(key: string, label: string, busy: string, run: () => void, kind = '', name = '', blocked = false)}
	<button type="button" class="w-btn w-btn--sm {kind}" aria-label={name || undefined} aria-busy={pendingAction === key} disabled={Boolean(pendingAction) || blocked} onclick={run}>{pendingAction === key ? busy : label}</button>
{/snippet}

{#snippet heading(id: string, label: string, count: number | null = null)}
	<h3 class="w-kicker" {id}>{label}{#if count !== null}<span class="w-count">{count}</span>{/if}</h3>
{/snippet}

<div class="friends-panel">
	{#if $friendships.loading && !$friendships.ready}<LoadLine label={$_('friends.loading')} />{/if}
	{#if $friendships.error}
		<div class="w-notice w-notice--danger" role="alert">
			<span>{$friendships.error}</span>
			<button type="button" class="w-btn w-btn--sm" onclick={() => refreshFriendships()}>{$_('friends.retry')}</button>
		</div>
	{/if}
	{#if actionError}<p class="friends-said is-error" role="alert">{actionError}</p>{/if}
	<p class="friends-said" class:is-empty={!actionNotice} role="status">{actionNotice}</p>

	{#if $friendships.incoming.length > 0}
		<section aria-labelledby="incoming-friends-title">
			{@render heading('incoming-friends-title', $_('friends.requests_to_review'), $friendships.incoming.length)}
			{#each $friendships.incoming as request (request.id)}
				<div class="friend-row">
					{@render who(rowOf(request), $_('friends.wants_friends'))}
					<div class="friend-acts">
						{@render act(`decline-${request.id}`, $_('friends.decline'), $_('friends.declining'), () => runAction(`decline-${request.id}`, () => dismissFriendship(request.id), $_('friends.declined')), 'w-btn--quiet')}
						{@render act(`accept-${request.id}`, $_('friends.accept'), $_('friends.accepting'), () => runAction(`accept-${request.id}`, () => acceptFriendship(request.id), $_('friends.now_friends', { values: { name: request.username } })))}
					</div>
				</div>
			{/each}
		</section>
	{/if}

	{#if $friendships.outgoing.length > 0}
		<section aria-labelledby="outgoing-friends-title">
			{@render heading('outgoing-friends-title', $_('friends.sent_requests'), $friendships.outgoing.length)}
			{#each $friendships.outgoing as request (request.id)}
				<div class="friend-row">
					{@render who(rowOf(request), $_('friends.waiting_reply'))}
					<div class="friend-acts">
						<button
							type="button"
							class="w-ibtn w-ibtn--sm"
							aria-label={$_('friends.cancel_label', { values: { name: request.username } })}
							title={$_('friends.cancel_title')}
							disabled={Boolean(pendingAction)}
							onclick={() => runAction(`cancel-${request.id}`, () => dismissFriendship(request.id), $_('friends.cancelled'))}
						><Icon name="x" size={16} /></button>
					</div>
				</div>
			{/each}
		</section>
	{/if}

	{#if $friendships.ready}
		<section aria-labelledby="friends-list-title">
			{@render heading('friends-list-title', $_('friends.friends_heading'), $friendships.friends.length)}
			{#each visibleFriends as person (person.user_id)}
				{@const row = rowOf(person)}
				<div class="friend-row">
					{@render who(row, statusLabel(row.status), true)}
					<div class="friend-acts">
						<button
							type="button"
							class="w-ibtn w-ibtn--sm friend-later"
							aria-label={$_('friends.remove_label', { values: { name: person.username } })}
							title={$_('friends.remove')}
							aria-busy={pendingAction === `remove-${person.user_id}`}
							disabled={Boolean(pendingAction)}
							onclick={() => void confirmRemove(person)}
						><Icon name="minus" size={16} /></button>
						{@render act('message', $_('friends.message'), $_('friends.message'), () => onmessage(userFromPerson(person)))}
					</div>
				</div>
			{:else}
				<p class="friends-none">{$friendships.friends.length ? $_('friends.no_match') : $_('friends.none_yet')}</p>
			{/each}
		</section>
	{/if}

	<section aria-labelledby="find-friends-title">
		{@render heading('find-friends-title', $_('friends.people_heading'), discoverable.length || null)}
		{#each discoverable as person (person.dbUserId)}
			{@const asked = friendshipRelation($friendships, person.dbUserId).kind === 'outgoing'}
			<div class="friend-row">
				{@render who({ name: person.username, color: person.color, font: person.usernameFont, picture: person.profilePicture, status: person.status }, person.handle ? `@${person.handle}` : statusLabel(person.status), true)}
				<div class="friend-acts">
					<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('friends.message')} title={$_('friends.message')} disabled={Boolean(pendingAction)} onclick={() => onmessage(person)}><Icon name="dm" size={16} /></button>
					{#if asked}
						<span class="friend-asked" aria-label={$_('friends.request_sent_label', { values: { name: person.username } })}>{$_('friends.request_sent')}</span>
					{:else}
						{@render act(`add-${person.dbUserId}`, $_('friends.add'), $_('friends.sending'), () => runAction(`add-${person.dbUserId}`, () => requestFriendship(person.dbUserId!), $_('friends.sent_to', { values: { name: person.username } })), '', '', !$friendships.ready)}
					{/if}
				</div>
			</div>
		{:else}
			<p class="friends-none">{!canManageFriends ? $_('friends.sign_in') : search ? $_('friends.no_people_match') : $_('friends.all_here')}</p>
		{/each}
	</section>
</div>

<style>
	.friends-panel {
		flex: 1;
		box-sizing: border-box;
		width: 100%;
		min-height: 0;
		padding: 0 var(--w-gutter) 40px;
		overflow: auto;
		container: friends-panel / inline-size;
		color: var(--w-text);
	}
	section {
		max-width: 880px;
	}
	h3 {
		display: flex;
		align-items: baseline;
		gap: 8px;
		margin: 0;
		padding: 24px 0 8px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.friends-said {
		max-width: 880px;
		margin: 16px 0 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.friends-said.is-empty {
		margin: 0;
	}
	.friends-said.is-error {
		color: var(--w-danger);
	}
	.friends-none {
		margin: 0;
		padding: 14px 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.friend-row {
		display: grid;
		grid-template-columns: 32px minmax(0, 1fr) auto;
		align-items: center;
		gap: 4px 12px;
		min-height: 52px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.friend-stamp {
		position: relative;
		display: grid;
		place-items: center;
		width: 32px;
		height: 32px;
		border-radius: var(--w-avr);
		background: var(--disc, var(--w-raise));
		color: var(--on, var(--w-text));
		font: 600 calc(14px * var(--w-fs)) / 1 var(--w-serif);
		user-select: none;
	}
	.friend-stamp :global(:is(img, canvas, video)) {
		width: 100%;
		height: 100%;
		border-radius: inherit;
		object-fit: cover;
	}
	.friend-stamp i {
		position: absolute;
		right: -2px;
		bottom: -2px;
		width: 10px;
		height: 10px;
		border-radius: var(--w-avr);
		background: var(--w-online);
		box-shadow: 0 0 0 2px var(--w-bg);
	}
	.friend-stamp i[data-presence='away'] {
		background: var(--w-warn);
	}
	.friend-stamp i[data-presence='busy'] {
		background: var(--w-danger);
	}
	.friend-who {
		display: grid;
		gap: 1px;
		min-width: 0;
	}
	.friend-who > * {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.friend-who strong {
		font: var(--w-t-label);
	}
	.friend-who > span {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.friend-acts {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 4px;
	}
	.friend-asked {
		padding-inline: 10px;
		color: var(--w-faint);
		font: var(--w-t-caption);
		white-space: nowrap;
	}
	/* Removing someone is the rare thing on this row, so it waits for the row to be in hand. */
	@media (hover: hover) {
		.friend-row :global(.friend-later) {
			opacity: 0;
		}
		.friend-row:is(:hover, :focus-within) :global(.friend-later),
		.friend-row :global(.friend-later[aria-busy='true']) {
			opacity: 1;
		}
	}
	@container friends-panel (max-width: 460px) {
		.friend-row {
			min-height: 60px;
		}
		.friend-row :global(.w-btn) {
			padding-inline: 10px;
		}
	}
</style>
