<script lang="ts">
	import { directoryNavigation } from '$lib/suggestions/directory';
	import { _ } from '$lib/i18n';
	import { confirmAction } from '$lib/confirm';
	import { onMount } from 'svelte';
	import { users, serverMembers, currentUser, kickGroupMember, addGroupMember, leaveGroup } from '$lib/socket';
	import { listedMembers } from '$lib/guestMemberVisibility';
	import { buildDmDirectoryUsers, getDmDirectoryKey } from '$lib/dmUserDirectory';
	import { inkFor } from '$lib/theme/identity';
	import GroupAvatar from './GroupAvatar.svelte';
	import Icon from './ui/Icon.svelte';
	import type { Channel, User } from '$lib/socket';
	import { overlayStyle } from '$lib/overlayStyle';
	import { mediaUrl } from '$lib/mediaUrl';
	import { toStore } from 'svelte/store';
	import { hasBotMember } from '$lib/dm/botSwitch';
	import { leaveGroupBody } from '$lib/dm/leaveConversation';
	import { createBotSwitch } from '$lib/dm/botWorkspaceToggle';
	import { isGuestAccount } from '$lib/guestAccount';
	import BotWorkspaceSwitch from './BotWorkspaceSwitch.svelte';

	const directoryKeys = directoryNavigation();

	let { channel }: { channel: Channel } = $props();
	let showAddMember = $state(false);
	let addSearchQuery = $state('');
	let busy = $state(false);
	let operationError = $state('');

	// Mirrors the popout `disableAllBanners` profile-visibility kill switch
	// (localStorage `wabi:profile:visibility` -> disableAll).
	let disableAllBanners = $state(false);

	onMount(() => {
		try {
			const raw = localStorage.getItem('wabi:profile:visibility');
			if (!raw) return;
			const v = JSON.parse(raw);
			if (typeof v.disableAll === 'boolean') disableAllBanners = v.disableAll;
		} catch {
			// ignore malformed local state
		}
	});
	let myStableId = $derived($currentUser ? getDmDirectoryKey($currentUser) : null);
	let isOwner = $derived(Boolean(myStableId && channel.ownerId === myStableId));
	let directory = $derived(buildDmDirectoryUsers({
		onlineUsers: $users, serverMembers: $serverMembers, currentUser: null
	}));
	let memberRecords = $derived((channel.members || []).map((stableId): User => {
		return directory.find(user => getDmDirectoryKey(user) === stableId) ||
			(channel.memberUsers || []).find(user => getDmDirectoryKey(user) === stableId) ||
			{ id: stableId, username: stableId.startsWith('user-') ? $_('group_settings.user_id', { values: { id: stableId.slice(5) } }) : stableId,
			  color: 'var(--text-muted)', status: 'offline' };
	}));
	let addableUsers = $derived(buildDmDirectoryUsers({
		onlineUsers: $users, serverMembers: listedMembers($serverMembers), currentUser: $currentUser, searchQuery: addSearchQuery
	}).filter(user => /^user-[1-9][0-9]*$/.test(getDmDirectoryKey(user)) &&
		!channel.members?.includes(getDmDirectoryKey(user))));

	// Only a group with a bot in it has something to switch, and a guest may not.
	let withBot = $derived(!isGuestAccount($currentUser) && hasBotMember(channel.members ?? [], [...$serverMembers, ...$users]));
	const botSwitch = createBotSwitch(toStore(() => ({ id: channel.id, asked: withBot })));

	async function perform(work: () => Promise<void>, after?: () => void) {
		if (busy) return;
		const id = channel.id;
		busy = true;
		operationError = '';
		try {
			await work();
			if (channel?.id === id) after?.();
		} catch (error) {
			if (channel?.id === id) operationError = error instanceof Error ? error.message : $_('group_settings.confirm_failed');
		} finally { busy = false; }
	}
	async function handleKick(member: User) {
		const sure = await confirmAction({ title: $_('group_settings.remove_title', { values: { name: member.username } }), body: $_('group_settings.remove_body'), confirm: $_('group_settings.remove_confirm'), danger: true });
		if (!sure) return;
		return perform(() => kickGroupMember(channel.id, getDmDirectoryKey(member)));
	}
	function handleAdd(user: User) {
		return perform(() => addGroupMember(channel.id, getDmDirectoryKey(user)), () => {
			showAddMember = false;
			addSearchQuery = '';
		});
	}
	async function handleLeave() {
		const leave = await confirmAction({ title: $_('dm.leave_group_title'), body: leaveGroupBody(channel, $_), confirm: $_('dm.leave_group_confirm'), danger: true });
		if (!leave) return;
		// The authoritative removal closes only this group's selected surfaces.
		return perform(() => leaveGroup(channel.id));
	}
	function isMemberCurrentUser(member: User): boolean {
		return getDmDirectoryKey(member) === myStableId;
	}
</script>

{#snippet stamp(person: User, size: 24 | 32)}
	<span class="stamp" class:stamp--small={size === 24} style={$inkFor(person.roleColor || person.color)}>
		{#if person.profilePicture}
			<img src={mediaUrl(person.profilePicture)} alt="" />
		{:else}
			<span aria-hidden="true">{person.username.charAt(0).toUpperCase()}</span>
		{/if}
		{#if person.overlayUrl && !disableAllBanners}
			<span class="avatar-overlay-badge" style={overlayStyle(person)} aria-hidden="true"></span>
		{/if}
	</span>
{/snippet}

<div class="group" aria-busy={busy}>
	<header>
		<GroupAvatar {channel} size={56} />
		<div>
			<h3>{channel.name}</h3>
			<p>{$_('group_settings.member_count', { values: { count: channel.members?.length || 0 } })}</p>
		</div>
	</header>
	{#if operationError}<p class="state state--error" role="alert">{operationError}</p>{/if}
	{#if busy}<p class="state" role="status">{$_('group_settings.waiting')}</p>{/if}

	<section aria-labelledby="group-members">
		<div class="section-head">
			<h4 class="w-kicker" id="group-members">{$_('group_settings.members')}</h4>
			{#if isOwner}
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={busy} aria-expanded={showAddMember} onclick={() => { showAddMember = !showAddMember; }}>
					<Icon name={showAddMember ? 'x' : 'plus'} size={14} />
					{$_('group_settings.add')}
				</button>
			{/if}
		</div>

		{#if showAddMember && isOwner}
			<div class="add">
				<label class="w-field w-field--chrome">
					<Icon name="search" size={16} />
					<input use:directoryKeys.field type="search" placeholder={$_('group_settings.search_users')} aria-label={$_('group_settings.search_invitees')} disabled={busy} bind:value={addSearchQuery} />
				</label>
				<ul class="found" use:directoryKeys.list>
					{#each addableUsers.slice(0, 10) as user (user.id)}
						<li>
							<button type="button" class="row add-user-item" disabled={busy} onclick={() => handleAdd(user)}>
								{@render stamp(user, 24)}
								<span class="name">{user.username}</span>
								<Icon name="plus" size={14} />
							</button>
						</li>
					{:else}
						<li class="no-users">{$_('group_settings.no_users')}</li>
					{/each}
				</ul>
			</div>
		{/if}

		<ul>
			{#each memberRecords as member (member.id)}
				<li class="row">
					{@render stamp(member, 32)}
					<span class="name">{member.username}</span>
					<span class="word">
						{channel.ownerId === getDmDirectoryKey(member) ? $_('group_settings.owner') : ''}{channel.ownerId === getDmDirectoryKey(member) && isMemberCurrentUser(member) ? ' · ' : ''}{isMemberCurrentUser(member) ? $_('group_settings.you') : ''}
					</span>
					{#if isOwner && !isMemberCurrentUser(member)}
						<button type="button" class="w-ibtn w-ibtn--sm remove" disabled={busy} aria-label={$_('group_settings.remove_aria', { values: { name: member.username } })} onclick={() => handleKick(member)} title={$_('group_settings.remove_title')}>
							<Icon name="x" size={16} />
						</button>
					{/if}
				</li>
			{/each}
		</ul>
		{#if isOwner}<p class="state">{$_('group_settings.avatar_note')}</p>{/if}
	</section>

	{#if withBot}
		<section><BotWorkspaceSwitch setting={botSwitch} /></section>
	{/if}

	<footer>
		<button type="button" class="w-btn w-btn--danger" disabled={busy} onclick={handleLeave}>{$_('group_settings.leave')}</button>
	</footer>
</div>

<style>
	.group {
		display: flex;
		flex-direction: column;
		gap: 20px;
		height: 100%;
		padding: 20px var(--w-gutter, 16px);
		overflow-y: auto;
		color: var(--w-text);
		font: var(--w-t-ui);
	}
	h3,
	h4,
	p,
	ul {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	header {
		display: flex;
		align-items: center;
		gap: 16px;
	}
	header > div:last-child {
		min-width: 0;
	}
	h3 {
		font: var(--w-t-heading);
		overflow-wrap: anywhere;
	}
	header p,
	.state {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	section > .state {
		padding-top: 10px;
	}
	.state--error {
		color: var(--w-danger);
		overflow-wrap: anywhere;
	}
	.section-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		min-height: 36px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.add {
		padding: 10px 0 12px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.add .w-field {
		width: 100%;
	}
	.found {
		max-height: 196px;
		margin-top: 6px;
		overflow-y: auto;
	}
	.row {
		display: flex;
		align-items: center;
		gap: 12px;
		width: 100%;
		min-height: 48px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.add-user-item {
		min-height: 38px;
		padding: 0 8px;
		border: 0;
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--w-text);
		font: var(--w-t-ui);
		text-align: left;
		cursor: pointer;
	}
	.add-user-item :global(svg) {
		color: var(--w-mute);
	}
	.add-user-item:hover:not(:disabled) {
		background: var(--w-raise);
	}
	.add-user-item:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	.name {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		font: var(--w-t-label);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.word,
	.no-users {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.no-users {
		padding: 10px 8px;
	}
	.stamp {
		position: relative;
		display: grid;
		flex: none;
		place-items: center;
		width: 32px;
		height: 32px;
		border-radius: var(--w-avr, 50%);
		background: var(--disc, var(--w-raise));
		color: var(--on, var(--w-text));
		font: 600 14px / 1 var(--w-serif);
	}
	.stamp--small {
		width: 24px;
		height: 24px;
		font-size: 12px;
	}
	.stamp img {
		width: 100%;
		height: 100%;
		border-radius: inherit;
		object-fit: cover;
	}
	footer {
		margin-top: auto;
		padding-top: 16px;
		border-top: var(--w-bw) solid var(--w-line);
	}
	@media (pointer: coarse) {
		.remove {
			width: 44px;
			height: 44px;
		}
		.add-user-item {
			min-height: 44px;
		}
	}
</style>
