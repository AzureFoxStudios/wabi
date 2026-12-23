<script lang="ts">
	import { heldRoleIds, listedRoles, refreshRoleHolders, roleHolders, rolesHeldBy, setMemberRoles, toggledRoleIds } from '$lib/serverRoles';
	import { _ } from '$lib/i18n';
	import type { User, UserBadge } from '$lib/socket';
	import RoleBadge from '$lib/components/RoleBadge.svelte';
	import { getDmDirectoryKey } from '$lib/dmUserDirectory';
	import { rolesOfferedTo } from '$lib/adminRankAffordances';
	import type { AdminBadgeMutationState } from '$lib/adminBadgeMutation';

	type ManagedUserRole = 'member' | 'mod' | 'admin';

	let { sortedUsers, searchQuery, canManageRoles, canManageTargetUser, canChangeTargetRole = canManageTargetUser, canResetTargetPassword = canManageTargetUser, getRoleLabel,
		getManagedUserRole, manageableUserRoleOptions, isUserPaymentBlocked, paymentBlockBusyUserId, paymentControlsReady = false,
		onSearchInput, onMessage, onUserRoleChange, onTogglePaymentBlock, onResetPassword, roleBusyUserIds = [], messagePendingUserId = null,
		badgeCatalog = [], onAssignBadge = null, onRemoveBadge = null,
		badgeMutationState = { pending: null, error: '', status: '' }, badgeControlsOnline = false }: {
		sortedUsers: User[]; searchQuery: string; canManageRoles: boolean;
		canManageTargetUser: (user: User) => boolean; canChangeTargetRole?: (user: User) => boolean; canResetTargetPassword?: (user: User) => boolean; getRoleLabel: (roleName?: string) => string;
		getManagedUserRole: (user: User) => ManagedUserRole; manageableUserRoleOptions: ManagedUserRole[];
		isUserPaymentBlocked: (user: User) => boolean; paymentBlockBusyUserId: number | null;
		paymentControlsReady?: boolean;
		onSearchInput: (value: string) => void; onMessage: (user: User) => void;
		onUserRoleChange: (user: User, role: ManagedUserRole) => void; onTogglePaymentBlock: (user: User) => void;
		onResetPassword: (user: User) => void;
		messagePendingUserId?: string | null;
		roleBusyUserIds?: number[]; badgeCatalog?: UserBadge[];
		onAssignBadge?: ((user: User, badgeId: string) => void) | null;
		onRemoveBadge?: ((user: User, badgeId: string) => void) | null;
		badgeMutationState?: AdminBadgeMutationState;
		badgeControlsOnline?: boolean;
	} = $props();

	const isUsableBadge = (badge: UserBadge): boolean => Boolean(badge.id?.trim() && badge.label?.trim());
	const availableBadges = $derived(badgeCatalog.filter(isUsableBadge));
	const heldBadges = (user: User): UserBadge[] => (user.badges ?? []).filter(isUsableBadge);
	const unheldBadges = (user: User): UserBadge[] =>
		availableBadges.filter((b) => !heldBadges(user).some((h) => h.id === b.id));

	// Listed roles (the one role list): a person can hold several; staff tick them here.
	let listedRoleBusyUserId = $state<number | null>(null);
	let listedRoleError = $state('');
	let listedRoleErrorUserId = $state<number | null>(null);
	async function toggleListedRole(userId: number, roleId: string, box: HTMLInputElement) {
		listedRoleBusyUserId = userId; listedRoleError = ''; listedRoleErrorUserId = null;
		try {
			await setMemberRoles(userId, toggledRoleIds(heldRoleIds(userId), roleId, box.checked));
		} catch (cause) {
			box.checked = !box.checked;
			listedRoleError = cause instanceof Error ? cause.message : $_('aul.roles_failed');
			listedRoleErrorUserId = userId;
		} finally { listedRoleBusyUserId = null; }
	}
	$effect(() => { void refreshRoleHolders(); });
</script>

<section class="admin-people" aria-label={$_('aul.region')}>
	<div class="admin-search-wrap">
		<input
			type="text"
			class="admin-search"
			placeholder={$_('admin.placeholders.search_users')}
			value={searchQuery}
			oninput={(e) => onSearchInput((e.currentTarget as HTMLInputElement).value)}
			aria-label={$_('aul.search_aria')}
		/>
	</div>
	{#if badgeMutationState.error}<p class="admin-badge-feedback" role="alert">{badgeMutationState.error}</p>{/if}
	{#if badgeMutationState.pending}<p class="admin-badge-pending" role="status">{$_('aul.updating_badges', { values: { username: badgeMutationState.pending.username } })}</p>
	{:else if badgeMutationState.status}<p class="admin-badge-status" role="status">{badgeMutationState.status}</p>{/if}
	{#if canManageRoles && !badgeControlsOnline}<p class="admin-badge-status">{$_('aul.reconnect_badges')}</p>{/if}
	<div class="admin-user-list">
		{#each sortedUsers as user (user.id)}
			{@const offeredRoles = rolesOfferedTo(user, manageableUserRoleOptions)}
			<div class="admin-user-item">
				<div class="admin-user-meta">
					<span class="admin-user-name">{user.username}</span>
					<RoleBadge {user} size="md" />
					{#if !user.dbUserId || user.isRegistered === false}
						<span class="admin-guest-badge">{getRoleLabel('guest')}</span>
					{/if}
					{#if user.dbUserId && isUserPaymentBlocked(user)}
						<span class="admin-payment-block-badge">{$_('aul.payments_restricted')}</span>
					{/if}
				</div>
				<div class="admin-actions">
					<button class="admin-person-action admin-message-action" type="button" disabled={messagePendingUserId !== null} onclick={() => onMessage(user)} aria-label={$_('aul.message_user', { values: { username: user.username } })}>
						<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
							<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
						</svg>
						<span>{$_('messages.message')}</span>
					</button>
					{#if messagePendingUserId === getDmDirectoryKey(user)}<span class="admin-person-status" role="status">{$_('aul.opening_conv')}</span>{/if}
					{#if canManageRoles}
						<label class="admin-role-control">
							<span>{$_('upop.role')}</span>
							<select
								class="admin-select admin-user-role-select"
								value={user.highestRole === 'owner' ? 'owner' : user.isRegistered === false ? 'guest' : getManagedUserRole(user)}
								disabled={!canChangeTargetRole(user) || (user.isBot === true && offeredRoles.length < 2) || roleBusyUserIds.includes(user.dbUserId ?? 0)}
								aria-label={$_('aul.role_for', { values: { username: user.username } })}
								onchange={(event) => {
									const select = event.currentTarget;
									const next = select.value as ManagedUserRole;
									select.value = getManagedUserRole(user);
									onUserRoleChange(user, next);
								}}
							>
								{#if user.highestRole === 'owner'}<option value="owner">{getRoleLabel('owner')}</option>{/if}
								{#if user.isRegistered === false}<option value="guest">{getRoleLabel('guest')}</option>{/if}
								{#if user.highestRole !== 'owner' && user.isRegistered !== false && getManagedUserRole(user) === 'admin' && !manageableUserRoleOptions.includes('admin')}<option value="admin">{getRoleLabel('admin')}</option>{/if}
								{#each offeredRoles as roleName (roleName)}
									<option value={roleName}>{getRoleLabel(roleName)}</option>
								{/each}
							</select>
						</label>
						{#if roleBusyUserIds.includes(user.dbUserId ?? 0)}<span class="admin-person-status" role="status">{$_('aul.updating_role')}</span>{/if}
						{#if canManageTargetUser(user)}
							{#if canResetTargetPassword(user)}
								<button class="admin-person-action admin-reset-password" type="button" aria-label={$_('aul.reset_pw_for', { values: { username: user.username } })} onclick={() => onResetPassword(user)}>{$_('apr.reset')}</button>
							{/if}
							<button
								class="admin-person-action admin-pay-toggle"
								type="button"
								disabled={!paymentControlsReady || !user.dbUserId || paymentBlockBusyUserId !== null}
								onclick={() => onTogglePaymentBlock(user)}
							>
								{#if paymentBlockBusyUserId === user.dbUserId}
									{$_('aul.updating')}
								{:else if isUserPaymentBlocked(user)}
									{$_('aul.allow_pay')}
								{:else}
									{$_('aul.restrict_pay')}
								{/if}
							</button>
						{/if}
						{#if user.dbUserId && user.isRegistered !== false && $listedRoles.length > 0}
							<details class="admin-person-badges admin-person-roles">
								<summary aria-label={$_('aul.manage_roles_for', { values: { username: user.username } })}>{$_('aul.roles')}{#if rolesHeldBy($listedRoles, $roleHolders, user.dbUserId).length > 0}<span class="admin-badge-count">{rolesHeldBy($listedRoles, $roleHolders, user.dbUserId).length}</span>{/if}</summary>
								<div class="admin-badge-control">
									{#each $listedRoles as role (role.id)}
										<label class="admin-role-check">
											<input type="checkbox" checked={($roleHolders[String(user.dbUserId)] ?? []).includes(role.id)} disabled={listedRoleBusyUserId !== null} onchange={(event) => void toggleListedRole(user.dbUserId!, role.id, event.currentTarget)} />
											<span>{role.name}</span>
										</label>
									{/each}
								</div>
								{#if listedRoleError && listedRoleErrorUserId === user.dbUserId}<p class="admin-badge-feedback" role="alert">{listedRoleError}</p>{/if}
							</details>
						{/if}
						{#if canManageTargetUser(user) && onAssignBadge && onRemoveBadge && (heldBadges(user).length > 0 || unheldBadges(user).length > 0)}
							<details class="admin-person-badges">
								<summary aria-label={$_('aul.manage_badges_for', { values: { username: user.username } })}>{$_('profile_settings.badges_heading')}{#if heldBadges(user).length > 0}<span class="admin-badge-count">{heldBadges(user).length}</span>{/if}</summary>
								<div class="admin-badge-control">
								{#each heldBadges(user) as badge (badge.id)}
									<button
										class="admin-person-action admin-badge-chip"
										type="button"
										aria-label={$_('aul.remove_badge_from', { values: { badge: badge.label, username: user.username } })}
										disabled={!badgeControlsOnline || badgeMutationState.pending !== null}
										onclick={() => onRemoveBadge?.(user, badge.id)}
									>
										<span class="admin-badge-chip-icon">{badge.icon}</span>
										{badge.label}
										<span class="admin-badge-chip-x" aria-hidden="true">×</span>
									</button>
								{/each}
								{#if unheldBadges(user).length > 0}
									<select
										class="admin-select admin-badge-select"
										aria-label={$_('aul.add_badge_for', { values: { username: user.username } })}
										disabled={!badgeControlsOnline || badgeMutationState.pending !== null}
										value=""
										onchange={(event) => {
													const value = (event.currentTarget as HTMLSelectElement).value;
													if (value) onAssignBadge?.(user, value);
													(event.currentTarget as HTMLSelectElement).value = '';
												}}
									>
										<option value="">{$_('aul.add_badge_select')}</option>
										{#each unheldBadges(user) as badge (badge.id)}
											<option value={badge.id}>{badge.icon} {badge.label}</option>
										{/each}
									</select>
								{/if}
								</div>
							</details>
						{/if}
					{/if}
				</div>
			</div>
		{:else}
			<div class="admin-empty">{$_('admin.empty.search')}</div>
		{/each}
	</div>
</section>

<style>
	/* A name on the left; its controls in columns on the right, so the same control sits at the
	   same place in every row whether or not a person has all of them. */
	.admin-people {
		display: grid;
		gap: 12px;
		min-width: 0;
	}
	.admin-people .admin-search {
		width: 100%;
		max-width: 420px;
		height: 38px;
	}
	.admin-badge-feedback,
	.admin-badge-pending,
	.admin-badge-status {
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
		overflow-wrap: anywhere;
	}
	.admin-badge-feedback {
		padding: 8px 12px;
		border-left: 2px solid var(--w-danger);
		color: var(--w-danger);
	}
	.admin-people .admin-user-list {
		display: grid;
		gap: 0;
		min-width: 0;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.admin-people .admin-user-item {
		display: grid;
		grid-template-columns: minmax(144px, 1fr) minmax(0, max-content);
		align-items: start;
		gap: 4px 24px;
		min-width: 0;
		padding: 8px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.admin-people .admin-user-meta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 8px;
		min-width: 0;
		min-height: 32px;
	}
	.admin-people .admin-user-name {
		max-width: 100%;
		color: var(--w-text);
		font: var(--w-t-subhead);
		overflow-wrap: anywhere;
	}
	.admin-payment-block-badge {
		color: var(--w-danger);
		font: var(--w-t-caption);
	}
	.admin-people .admin-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: flex-end;
		gap: 4px 8px;
		min-width: 0;
	}
	.admin-message-action svg {
		flex: none;
		width: 16px;
		height: 16px;
	}
	.admin-people .admin-role-control {
		display: flex;
		align-items: center;
		gap: 8px;
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.admin-people .admin-user-role-select {
		width: 136px;
	}
	.admin-people .admin-reset-password {
		min-width: 128px;
	}
	.admin-people .admin-pay-toggle {
		min-width: 136px;
	}
	.admin-person-status {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.admin-person-badges {
		min-width: 0;
	}
	.admin-person-badges[open] {
		flex-basis: 100%;
	}
	.admin-person-badges summary {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		min-height: 32px;
		padding: 0 4px;
		list-style: none;
	}
	.admin-person-badges summary::after {
		width: 5px;
		height: 5px;
		border-right: 1.5px solid;
		border-bottom: 1.5px solid;
		transform: translateY(-2px) rotate(45deg);
		content: '';
	}
	.admin-person-badges[open] summary::after {
		transform: translateY(1px) rotate(225deg);
	}
	.admin-badge-count {
		color: var(--w-faint);
		font: var(--w-t-mono);
	}
	.admin-people .admin-badge-control {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		min-width: 0;
		padding: 4px 0;
	}
	.admin-badge-chip-icon {
		line-height: 1;
	}
	.admin-badge-chip-x {
		color: var(--w-faint);
	}
	.admin-people .admin-badge-chip:hover:not(:disabled) .admin-badge-chip-x {
		color: var(--w-danger);
	}
	.admin-role-check {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		min-height: 32px;
		color: var(--w-text);
		font: var(--w-t-ui);
	}
	@media (max-width: 900px) {
		.admin-people .admin-user-item {
			grid-template-columns: minmax(0, 1fr);
		}
		.admin-people .admin-actions {
			justify-content: flex-start;
		}
	}
	@media (max-width: 640px), (pointer: coarse) {
		.admin-people .admin-search,
		.admin-person-badges summary,
		.admin-role-check {
			min-height: 44px;
		}
	}
</style>
