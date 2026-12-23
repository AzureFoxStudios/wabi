<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { layoutStore } from '$lib/layoutStore';
	import { getAuthToken } from '$lib/authSession';
	import { channels, currentChannel, currentUser, users, joinChannel } from '$lib/socket';
	import Icon from './ui/Icon.svelte';
	import RoleBadge from './RoleBadge.svelte';
	import { getAdminPaymentAccessPolicy, getApiBase, type PaymentAccessPolicy } from '$lib/api';
	import { unavailableDashboardMetrics } from '$lib/adminDashboard';

	type ServerPulse = { onlineUsers: number; totalUsers: number };
	type HealthInfo = {
		status: string;
		writerRunning: boolean;
		projectionHealthy: boolean;
		appliedCommitSeq: string;
		uptimeSeconds: number;
		processMemoryBytes: number;
	};
	type AuditEntry = {
		id: string;
		action: string;
		performedBy?: string;
		targetUser?: string;
		targetChannel?: string;
		details?: string;
		createdAt: string | null;
	};

	let serverPulse: ServerPulse | null = null;
	let serverPulseLoading = false;
	let channelPulseError = false;
	let health: HealthInfo | null = null;
	let recentAudit: AuditEntry[] = [];
	let unavailableMetrics: string[] = [];
	let modSignals = {
		openReports: null as number | null,
		bannedUsers: null as number | null,
		mutedUsers: null as number | null,
		auditEntries: null as number | null
	};

	let paymentPolicy: PaymentAccessPolicy | null = null;
	let paymentPolicyLoading = false;
	let paymentForbidden = false;

	$: role = $currentUser?.highestRole || 'member';
	$: canManage = role === 'owner' || role === 'admin';
	$: canModerate = canManage || role === 'mod';

	$: activeChannel = $channels.find((ch) => ch.id === $currentChannel) || null;
	$: textChannels = $channels.filter(
		(ch) => ch.type === 'text' || ch.type === 'public' || ch.type === 'thread_public'
	);
	$: onlineCount = $users.filter((u) => u.status === 'active' || u.status === 'away' || u.status === 'busy').length;
	$: staffOnline = $users.filter(
		(u) =>
			(u.highestRole === 'owner' || u.highestRole === 'admin' || u.highestRole === 'mod') &&
			(u.status === 'active' || u.status === 'away' || u.status === 'busy')
	);

	async function loadServerPulse() {
		const token = getAuthToken();
		if (!token) return;
		serverPulseLoading = true;
		try {
			const res = await fetch(`${getApiBase()}/api/admin/stats`, {
				headers: { Authorization: `Bearer ${token}` }
			});
			if (res.ok) {
				const data = await res.json();
				serverPulse = {
					onlineUsers: data?.overview?.onlineUsers ?? 0,
					totalUsers: data?.overview?.totalUsers ?? 0
				};
				health = data?.extra?.health ?? null;
				recentAudit = Array.isArray(data?.recentAudit) ? data.recentAudit : [];
				unavailableMetrics = Array.isArray(data?.extra?.unavailableMetrics)
					? data.extra.unavailableMetrics
					: [];
				// Moderation counts only — this client has no report queue, ban
				// log, or mute history store. Null means "not reported", not zero.
				const missing = unavailableDashboardMetrics(data?.extra);
				const pickCount = (value: unknown, metric: string): number | null => {
					if (missing.has(metric)) return null;
					return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
				};
				modSignals = {
					openReports: pickCount(data?.overview?.openReports, 'openReports'),
					bannedUsers: pickCount(data?.overview?.bannedUsers, 'bannedUsers'),
					mutedUsers: pickCount(data?.overview?.mutedUsers, 'mutedUsers'),
					auditEntries: pickCount(data?.overview?.totalAuditEntries, 'totalAuditEntries')
				};
				channelPulseError = false;
			} else {
				// Finding 27: distinguish "no data" from request failure
				channelPulseError = true;
				console.warn(`[Admin] stats failed: HTTP ${res.status}`);
			}
		} catch (err) {
			channelPulseError = true;
			console.warn('[Admin] stats network error:', err);
		} finally {
			serverPulseLoading = false;
		}
	}

	async function loadPaymentStatus() {
		if (!canManage) return;
		const token = getAuthToken();
		if (!token) return;
		paymentPolicyLoading = true;
		paymentForbidden = false;
		try {
			paymentPolicy = await getAdminPaymentAccessPolicy(token);
		} catch {
			paymentForbidden = true;
		} finally {
			paymentPolicyLoading = false;
		}
	}

	function openDashboard() {
		layoutStore.showAdminCenterStage();
	}

	function selectChannel(channelId: string) {
		joinChannel(channelId);
	}

	onMount(() => {
		void loadServerPulse();
		void loadPaymentStatus();
		const interval = setInterval(loadServerPulse, 30000);
		return () => clearInterval(interval);
	});
</script>

<div class="ops-rail">
	<header class="ops-rail-head">
		<div class="ops-role-badge">
			{role}
		</div>
		<div class="ops-head-copy">
			<span class="ops-head-title">{$_('admin.head_title')}</span>
			<span class="ops-head-sub">{$_('admin.head_sub')}</span>
		</div>
	</header>

	<button type="button" class="w-btn ops-open-dashboard" on:click={openDashboard}>
		<Icon name="expand" />
		{$_('admin.open_dashboard')}
	</button>

	<div class="ops-cards">
		<div class="ops-card">
			<span class="ops-card-label">{$_('admin.card_pulse')}</span>
			{#if serverPulseLoading && !serverPulse}
				<span class="ops-card-value ops-muted">—</span>
			{:else if serverPulse}
				<span class="ops-card-value">
					<span class="ops-pulse-dot"></span>{serverPulse.onlineUsers}
					<span class="ops-card-unit">{$_('admin.pulse_unit', { values: { total: serverPulse.totalUsers } })}</span>
				</span>
			{:else}
				<span class="ops-card-value ops-muted">{$_('admin.no_data')}</span>
			{/if}
		</div>

		<div class="ops-card">
			<span class="ops-card-label">{$_('admin.card_channel')}</span>
			{#if activeChannel}
				<span class="ops-card-value ops-channel-name">#{activeChannel.name}</span>
				<span class="ops-card-unit">{activeChannel.type}</span>
			{:else}
				<span class="ops-card-value ops-muted">{$_('admin.none_active')}</span>
			{/if}
		</div>

		<div class="ops-card">
			<span class="ops-card-label">{$_('admin.card_health')}</span>
			{#if health}
				<span class="ops-card-value">
					<span class="ops-pulse-dot" class:ops-pulse-degraded={health.status !== 'ready'}></span>
					{health.status === 'ready' ? $_('media_albums.ready') : $_('admin.health_degraded')}
				</span>
				<span class="ops-card-unit">
					{health.writerRunning ? $_('admin.writer_up') : $_('admin.writer_down')} · {health.projectionHealthy ? $_('admin.proj_ok') : $_('admin.proj_degraded')}
				</span>
			{:else if channelPulseError}
				<span class="ops-card-value ops-muted">{$_('admin.unavailable')}</span>
			{:else}
				<span class="ops-card-value ops-muted">—</span>
			{/if}
		</div>
	</div>

	{#if canModerate}
	<section class="ops-section">
		<div class="ops-section-head">
			<span class="ops-section-label">{$_('admin.sec_moderation')}</span>
			{#if modSignals.openReports !== null}
				<span class="ops-section-count">{$_('admin.count_open', { values: { n: modSignals.openReports } })}</span>
			{/if}
		</div>
		<div class="ops-cards">
			<div class="ops-card">
				<span class="ops-card-label">{$_('admin.card_open_reports')}</span>
				{#if modSignals.openReports === null}
					<span class="ops-card-value ops-muted">{$_('payment_intent.na')}</span>
				{:else}
					<span class="ops-card-value">{modSignals.openReports}</span>
				{/if}
			</div>
			<div class="ops-card">
				<span class="ops-card-label">{$_('admin.card_banned')}</span>
				{#if modSignals.bannedUsers === null}
					<span class="ops-card-value ops-muted">{$_('payment_intent.na')}</span>
				{:else}
					<span class="ops-card-value">{modSignals.bannedUsers}</span>
				{/if}
			</div>
			<div class="ops-card">
				<span class="ops-card-label">{$_('calls.muted')}</span>
				{#if modSignals.mutedUsers === null}
					<span class="ops-card-value ops-muted">{$_('payment_intent.na')}</span>
				{:else}
					<span class="ops-card-value">{modSignals.mutedUsers}</span>
				{/if}
			</div>
			<div class="ops-card">
				<span class="ops-card-label">{$_('admin.card_audit')}</span>
				{#if modSignals.auditEntries === null}
					<span class="ops-card-value ops-muted">{$_('payment_intent.na')}</span>
				{:else}
					<span class="ops-card-value">{modSignals.auditEntries}</span>
				{/if}
			</div>
		</div>
		<span class="ops-card-unit">{$_('admin.moderation_note')}</span>
	</section>
	{/if}

	{#if recentAudit.length > 0}
		<section class="ops-section">
			<div class="ops-section-head">
				<span class="ops-section-label">{$_('admin.sec_recent_staff')}</span>
				<span class="ops-section-count">{recentAudit.length}</span>
			</div>
			<div class="ops-audit-list">
				{#each recentAudit as entry (entry.id)}
					<div class="ops-audit-item" title={entry.details || entry.action}>
						<span class="ops-audit-action">{entry.action}</span>
						<span class="ops-audit-meta">
							{#if entry.performedBy}<strong>{entry.performedBy}</strong>{/if}
							{#if entry.targetUser}<span>→ {entry.targetUser}</span>{/if}
							{#if entry.targetChannel}<span class="ops-audit-channel">#{entry.targetChannel}</span>{/if}
						</span>
					</div>
				{/each}
			</div>
		</section>
		{/if}

	<section class="ops-section">
		<div class="ops-section-head">
			<span class="ops-section-label">{$_('admin.sec_text_channels')}</span>
			<span class="ops-section-count">{textChannels.length}</span>
		</div>
		<div class="ops-channel-list">
			{#each textChannels.slice(0, 8) as channel (channel.id)}
				<button
					class="ops-channel"
					class:ops-channel-active={channel.id === $currentChannel}
					on:click={() => selectChannel(channel.id)}
				>
					<span class="ops-channel-hash" aria-hidden="true">#</span>
					<span class="ops-channel-name">{channel.name}</span>
				</button>
			{:else}
				<span class="ops-empty">{$_('admin.no_text_channels')}</span>
			{/each}
		</div>
	</section>

	<section class="ops-section">
		<div class="ops-section-head">
			<span class="ops-section-label">{$_('user.status.online')}</span>
			<span class="ops-section-count">{onlineCount}</span>
		</div>
		{#if staffOnline.length > 0}
			<div class="ops-staff-list">
				{#each staffOnline.slice(0, 5) as staff (staff.id)}
					<span class="ops-staff">
						<span class="ops-staff-dot"></span>
						<span class="ops-staff-name">{staff.username}</span>
						<RoleBadge user={staff} size="sm" />
						<span class="ops-staff-role">{staff.highestRole}</span>
					</span>
				{/each}
			</div>
		{:else}
			<span class="ops-empty">{$_('admin.no_staff')}</span>
		{/if}
	</section>

	{#if canManage}
		<section class="ops-section">
			<div class="ops-section-head">
				<span class="ops-section-label">{$_('profile_settings.payments_heading')}</span>
			</div>
			{#if paymentPolicyLoading}
				<span class="ops-empty">{$_('admin.loading')}</span>
			{:else if paymentForbidden}
				<span class="ops-empty">{$_('admin.restricted')}</span>
			{:else if paymentPolicy}
				<span class="ops-payment-status" class:ops-payment-on={paymentPolicy.enabled}>
					<span class="ops-payment-dot"></span>
					{paymentPolicy.enabled ? $_('server_policy.enabled') : $_('admin.pay_disabled')}
					{#if paymentPolicy.allowGuest}<span class="ops-payment-tag">{$_('admin.pay_guest')}</span>{/if}
				</span>
				<span class="ops-card-unit">{$_('admin.roles_allowed', { values: { count: paymentPolicy.allowedRoleNames.length } })}</span>
			{:else}
				<span class="ops-empty">{$_('admin.no_data')}</span>
			{/if}
		</section>
	{:else}
		<section class="ops-section">
			<div class="ops-section-head">
				<span class="ops-section-label">{$_('profile_settings.payments_heading')}</span>
			</div>
			<span class="ops-empty">{$_('admin.admin_only')}</span>
		</section>
	{/if}
</div>

<style>
	.ops-rail {
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		padding: 16px 20px 24px;
		overflow-y: auto;
	}
	.ops-rail-head {
		display: flex;
		flex-direction: row-reverse;
		align-items: baseline;
		justify-content: space-between;
		gap: 12px;
		margin-bottom: 12px;
	}
	.ops-head-copy {
		display: grid;
		min-width: 0;
	}
	.ops-head-title {
		color: var(--w-text);
		font: var(--w-t-label);
	}
	.ops-head-sub {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.ops-role-badge,
	.ops-staff-role {
		color: var(--w-faint);
		font: var(--w-t-micro);
		letter-spacing: 0.1em;
		text-transform: uppercase;
	}
	.ops-open-dashboard {
		width: 100%;
		margin-bottom: 20px;
	}

	/* Label on the left, its figure on the right, a hairline under each. */
	.ops-cards {
		display: grid;
	}
	.ops-card {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: baseline;
		gap: 2px 12px;
		padding: 8px 0;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.ops-card-label {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.ops-card-value {
		display: inline-flex;
		align-items: baseline;
		justify-content: flex-end;
		gap: 6px;
		min-width: 0;
		color: var(--w-text);
		font: var(--w-t-label);
		font-variant-numeric: tabular-nums;
	}
	.ops-card > .ops-card-unit {
		grid-column: 1 / -1;
	}
	.ops-card-unit,
	.ops-empty {
		color: var(--w-faint);
		font: var(--w-t-caption);
	}
	.ops-muted {
		color: var(--w-faint);
		font-weight: 400;
	}
	.ops-pulse-dot,
	.ops-staff-dot,
	.ops-payment-dot {
		display: inline-block;
		flex: none;
		align-self: center;
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--w-online);
	}
	.ops-pulse-degraded {
		background: var(--w-warn);
	}
	.ops-payment-dot {
		background: var(--w-faint);
	}
	.ops-payment-on .ops-payment-dot {
		background: var(--w-ok);
	}

	.ops-section {
		display: grid;
		gap: 8px;
		padding-top: 20px;
	}
	.ops-section-head {
		display: flex;
		align-items: center;
		gap: 12px;
	}
	.ops-section-head::after {
		flex: 1;
		order: 1;
		height: var(--w-bw);
		background: var(--w-line);
		content: '';
	}
	.ops-section-label {
		color: var(--w-faint);
		font: var(--w-t-kicker);
		letter-spacing: 0.12em;
		text-transform: uppercase;
	}
	.ops-section-count {
		order: 2;
		color: var(--w-faint);
		font: var(--w-t-mono);
	}
	.ops-section .ops-card:first-child {
		border-top: 0;
	}

	.ops-audit-list,
	.ops-staff-list {
		display: grid;
		gap: 8px;
	}
	.ops-audit-item {
		display: grid;
		min-width: 0;
	}
	.ops-audit-action {
		overflow: hidden;
		color: var(--w-text);
		font: var(--w-t-small);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.ops-audit-meta {
		display: flex;
		gap: 6px;
		min-width: 0;
		overflow: hidden;
		color: var(--w-faint);
		font: var(--w-t-caption);
	}
	.ops-audit-meta strong {
		color: var(--w-mute);
		font-weight: 500;
	}

	.ops-channel-list {
		display: grid;
		gap: 1px;
		margin-inline: -8px;
	}
	.ops-channel {
		display: flex;
		align-items: center;
		gap: 8px;
		width: 100%;
		min-height: 30px;
		padding: 0 8px;
		border: 0;
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--w-mute);
		font: var(--w-t-ui);
		text-align: left;
		cursor: pointer;
		transition: background-color var(--w-dur-1) var(--w-ease), color var(--w-dur-1) var(--w-ease);
	}
	.ops-channel:hover {
		background: color-mix(in srgb, var(--w-raise) 70%, transparent);
		color: var(--w-text);
	}
	.ops-channel-active {
		background: var(--w-raise);
		color: var(--w-text);
	}
	.ops-channel-hash {
		color: var(--w-faint);
		font: var(--w-t-mono);
	}
	.ops-channel-active .ops-channel-hash {
		color: var(--w-sig);
	}
	.ops-channel-name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.ops-staff {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
	}
	.ops-staff-name {
		flex: 1;
		overflow: hidden;
		color: var(--w-text);
		font: var(--w-t-ui);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.ops-payment-status {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.ops-payment-on {
		color: var(--w-text);
	}
	.ops-payment-tag {
		color: var(--w-faint);
		font: var(--w-t-micro);
		letter-spacing: 0.1em;
		text-transform: uppercase;
	}
	@media (pointer: coarse) {
		.ops-channel {
			min-height: 44px;
		}
	}
</style>
