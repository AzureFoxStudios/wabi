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

<section class="admin-people" aria-label="Server members">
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
	.admin-people { display: grid; gap: 1rem; min-width: 0; }
	.admin-badge-feedback, .admin-badge-pending, .admin-badge-status { margin: 0; color: var(--w-mute); font-size: 0.875rem; line-height: 1.6; overflow-wrap: anywhere; }
	.admin-badge-feedback { padding: 0.75rem 1rem; color: color-mix(in srgb, var(--w-text) 70%, var(--w-danger)); background: var(--accent-danger-soft); border-inline-start: 3px solid var(--w-danger); border-radius: calc(10px * var(--w-rs, 1)); }
	.admin-people .admin-search { width: 100%; min-height: 40px; padding: 0.5rem 0.75rem; font: inherit; font-size: .95rem; }
	@media (hover: none) { .admin-people .admin-person-action, .admin-people .admin-select { min-height: 44px; } }
	.admin-people .admin-user-list { display: grid; gap: 0; min-width: 0; border-top: var(--w-bw, 1px) solid var(--w-line); }
	.admin-people .admin-user-item { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1rem; min-width: 0; padding: .7rem .25rem; border: 0; border-bottom: var(--w-bw, 1px) solid var(--w-line); border-radius: 0; background: transparent; }
	.admin-people .admin-user-item:hover { background: var(--w-accent-soft); }
	.admin-people .admin-user-meta { display: flex; flex-wrap: wrap; align-items: center; flex: 1 1 12rem; gap: 0.5rem; min-width: 0; }
	.admin-people .admin-user-name { max-width: 100%; font: 600 1rem/1.4 var(--w-serif); line-height: 1.5; overflow-wrap: anywhere; }
	.admin-people .admin-payment-block-badge { height: auto; padding: 0.2rem 0.45rem; font-size: 0.75rem; line-height: 1.4; }
	.admin-people .admin-actions { display: flex; flex-direction: row; flex-wrap: wrap; align-items: center; justify-content: flex-start; gap: 0.625rem; min-width: 0; }
	.admin-people .admin-person-action { display: inline-flex; align-items: center; justify-content: center; gap: 0.45rem; min-width: 34px; min-height: 34px; border-radius: calc(8px * var(--w-rs, 1)); height: auto; padding: 0.55rem 0.7rem; background: var(--w-raise); color: var(--w-text); border: 1px solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); font: inherit; font-size: 0.875rem; line-height: 1.4; cursor: pointer; white-space: normal; }
	.admin-people .admin-person-action:not(:disabled):hover { background: var(--w-raise); }
	.admin-people .admin-person-action:disabled { opacity: 0.5; cursor: not-allowed; }
	.admin-message-action svg { flex: 0 0 18px; }
	.admin-people .admin-role-control { display: flex; flex-direction: row; align-items: center; gap: 0.5rem; margin: 0; color: var(--w-mute); font-size: 0.875rem; }
	.admin-people .admin-select { min-height: 34px; height: auto; max-width: 100%; padding: 0.55rem 0.65rem; background: var(--w-sink); color: var(--w-text); border: 1px solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); font: inherit; font-size: 0.875rem; line-height: 1.4; }
	.admin-people .admin-select:disabled { opacity: 0.65; cursor: not-allowed; }
	.admin-person-status { color: var(--w-mute); font-size: 0.875rem; line-height: 1.5; }
	.admin-person-badges { width: 100%; min-width: 0; }
	.admin-role-check { display: inline-flex; align-items: center; gap: 0.4rem; min-height: 34px; padding: 0 0.6rem; border: 1px solid var(--w-line); border-radius: calc(8px * var(--w-rs, 1)); font-size: 0.875rem; color: var(--w-text); }
	.admin-person-badges summary { width: fit-content; min-height: 44px; padding: 0.65rem 0.25rem; box-sizing: border-box; color: var(--w-mute); font-size: 0.875rem; line-height: 1.5; cursor: pointer; }
	.admin-person-badges summary:hover { color: var(--w-text); }
	.admin-badge-count { margin-inline-start: 0.5rem; font-variant-numeric: tabular-nums; }
	.admin-people .admin-badge-control { display: flex; flex-wrap: wrap; gap: 0.5rem; padding-top: 0.25rem; min-width: 0; }
	.admin-people .admin-badge-chip { background: var(--w-sink); }
	.admin-people :is(button, input, select, summary):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 3px; }
	@media (max-width: 600px) { .admin-people .admin-user-meta, .admin-people .admin-actions { width: 100%; flex-basis: 100%; } }
</style>
