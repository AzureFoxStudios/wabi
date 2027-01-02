<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount, tick } from 'svelte';
	import '$lib/../styles/components/server-center.css';
	import { currentUser } from '$lib/socket';
	import { layoutStore } from '$lib/layoutStore';
	import { getAuthToken, authSessionGeneration, onAuthSessionCleared } from '$lib/authSession';
	import { activeServerUrl } from '$lib/serverUrl';
	import { tryRefresh } from '$lib/api/authRefresh';
	import { adminSectionsFor, canManageServer, resolveAdminSection, type AdminSection } from '$lib/adminNavigation';
	import { adminSection, openOwnerSetup, ownerSetup, setupWaits } from '$lib/adminNavigationState';
	import { createAdminDashboardResource, emptyAdminSnapshot, AdminDashboardAccessError } from '$lib/adminDashboardResource';
	import { finishOwnerSetup } from '$lib/api/ownerSetup';
	import Icon from './ui/Icon.svelte';
	import Notice from './ui/Notice.svelte';
	import { isMobile } from '$lib/layoutStoreStates';
	import { closeOnBack } from '$lib/actions/closeOnBack';
	import type { IconName } from './ui/icons';
	import OverviewSection from './admin/OverviewSection.svelte';
	import ServerRulesOverview from './admin/ServerRulesOverview.svelte';
	import OwnerSetupWalkthrough from './admin/OwnerSetupWalkthrough.svelte';
	import ReportHandlingRow from './admin/ReportHandlingRow.svelte';
	import ServerHealthSection from './admin/ServerHealthSection.svelte';
	import DowntimePanel from './admin/DowntimePanel.svelte';
	import ModerationCenter from './admin/ModerationCenter.svelte';
	import CommunityRulesPanel from './admin/CommunityRulesPanel.svelte';
	import RaidModePanel from './admin/RaidModePanel.svelte';
	import ChannelAccessPanel from './admin/ChannelAccessPanel.svelte';
	import SafetyRulesPanel from './admin/SafetyRulesPanel.svelte';
	import PrivacyCenter from './admin/PrivacyCenter.svelte';
	import BotActivityLogRow from './admin/BotActivityLogRow.svelte';
	import BotBlobDownloadsRow from './admin/BotBlobDownloadsRow.svelte';
	import DiskShareRow from './admin/DiskShareRow.svelte';
	import EraseDeletedFilesRow from './admin/EraseDeletedFilesRow.svelte';
	import { showToast } from '$lib/toast';
	import StorageCenter from './admin/StorageCenter.svelte';
	import InfrastructureCenter from './admin/InfrastructureCenter.svelte';
	import AdminWorkspace from './AdminWorkspace.svelte';

	const icons: Partial<Record<AdminSection, IconName>> = {
		overview: 'home', rules: 'listOrdered', moderation: 'flag', safety: 'filter', privacy: 'shield', runtime: 'pulse', users: 'users', roles: 'key',
		channels: 'hash', ai: 'puzzle', storage: 'database', infrastructure: 'server', branding: 'palette', settings: 'gear', payments: 'sheet',
	};
	let snapshot = $state.raw(emptyAdminSnapshot());
	let now = $state(Date.now());
	let resource: ReturnType<typeof createAdminDashboardResource> | null = null;
	const role = $derived($currentUser?.highestRole?.toLowerCase() ?? 'member');
	const accountId = $derived($currentUser?.dbUserId ?? $currentUser?.id ?? null);
	const sections = $derived(adminSectionsFor(role));
	const section = $derived(resolveAdminSection($adminSection, role));
	const selected = $derived(sections.find(item => item.id === section));
	const knownAdminSections = new Set(['all', 'users', 'roles', 'channels', 'ai', 'gates', 'payments', 'runtime', 'branding', 'settings']);
	const workspaceSection = $derived<'all' | 'users' | 'roles' | 'channels' | 'ai' | 'gates' | 'payments' | 'runtime' | 'branding' | 'settings'>(knownAdminSections.has(section as string) ? (section as any) : 'all');
	const stale = $derived(Boolean(snapshot.stats && (snapshot.error || !snapshot.receivedAt || now - snapshot.receivedAt > 90_000)));

	$effect(() => {
		const server = $activeServerUrl;
		const identity = accountId;
		const allowed = canManageServer(role);
		snapshot = emptyAdminSnapshot();
		const off = onAuthSessionCleared(cleared => {
			if (cleared !== server) return;
			resource?.dispose();
			snapshot = emptyAdminSnapshot();
			// Retire the whole privileged editor, not only its statistics.
			// A same-account re-login must not inherit this session's draft.
			layoutStore.setCenterPanelView('chat');
		});
		if (!allowed || !identity) return off;
		const generation = authSessionGeneration(server);
		const isCurrent = () => authSessionGeneration(server) === generation;
		const owner = createAdminDashboardResource({
			onChange: next => { snapshot = next; now = Date.now(); },
			read: async signal => {
				const request = async () => {
					signal.throwIfAborted();
					if (!isCurrent()) throw new AdminDashboardAccessError($_('admin_stage.session_changed'));
					const token = getAuthToken(server);
					if (!token) throw new AdminDashboardAccessError($_('admin_stage.sign_in_status'));
					return fetch(server + '/api/admin/stats', { headers: { Authorization: 'Bearer ' + token }, credentials: 'include', signal });
				};
				let response = await request();
				if (response.status === 401 && isCurrent() && !signal.aborted && await tryRefresh(server)) response = await request();
				signal.throwIfAborted();
				if (!isCurrent()) throw new AdminDashboardAccessError($_('admin_stage.session_changed'));
				if (response.status === 401 || response.status === 403) throw new AdminDashboardAccessError($_('admin_stage.access_lost'));
				if (!response.ok) throw new Error($_('admin_stage.read_failed', { values: { status: response.status } }));
				if (!/\bjson\b/i.test(response.headers.get('content-type') ?? '')) throw new Error($_('admin_stage.no_snapshot_returned'));
				return response.json();
			},
		});
		resource = owner;
		void owner.refresh();
		const interval = setInterval(() => { now = Date.now(); if (!document.hidden) void owner.refresh(); }, 30_000);
		const visible = () => { now = Date.now(); if (!document.hidden) void owner.refresh(); };
		document.addEventListener('visibilitychange', visible);
		return () => {
			owner.dispose(); off(); clearInterval(interval); document.removeEventListener('visibilitychange', visible);
			if (resource === owner) resource = null;
		};
	});

	function navigate(destination: AdminSection): void {
		adminSection.set(destination);
		// A page starts at its top, not as deep as the one before it was read.
		content?.scrollTo({ top: 0 });
	}
	let content = $state<HTMLElement | null>(null);

	/** The server and account the set-up was opened for. For any other it closes and sends nothing. */
	let setupFor: string | null = null;
	const setupRealm = $derived(JSON.stringify([$activeServerUrl, $currentUser?.dbUserId ?? null]));
	const setupShown = $derived($ownerSetup !== 'closed' && role === 'owner');
	$effect.pre(() => {
		if (!setupShown) { if ($ownerSetup === 'closed') setupFor = null; }
		else if (setupFor === null) setupFor = setupRealm;
		if (setupFor !== null && setupFor !== setupRealm) { setupFor = null; closeSetup('moved'); }
	});
	/** `why`: finished or skipped, the phone's Back, or another server or account came. */
	function closeSetup(why: 'done' | 'back' | 'moved'): void {
		const first = $ownerSetup === 'first';
		ownerSetup.set('closed');
		if (why === 'moved') { layoutStore.setCenterPanelView('chat'); showToast($_('owner_setup.moved'), 'info', 10_000); }
		else {
			// Back decides nothing: Admin goes on offering it.
			if (why === 'done') setupWaits.set(null);
			if (first) navigate('overview');
		}
	}

	/** The owner does not want the set-up: the server notes it, and the line that offers it goes. */
	function skipSetup(): void {
		setupWaits.set(null);
		void finishOwnerSetup($activeServerUrl).then((noted) => { if (!noted) showToast($_('owner_setup.done_failed'), 'info', 10_000); });
	}

	async function back(): Promise<void> {
		layoutStore.setCenterPanelView('chat');
		await tick();
		// The workspace control in the stage header: the bar's one tab stop, or the phone's button.
		document.querySelector<HTMLButtonElement>('.stage-bar .w-folio [role="tab"][tabindex="0"], .stage-bar .w-folio-trigger')?.focus();
	}

	onMount(() => {
		document.querySelector<HTMLButtonElement>('.admin-back-btn')?.focus();
		// Leaving Admin any other way ends it here; on a new server Admin still offers it.
		return () => ownerSetup.set('closed');
	});
</script>

{#if $isMobile}<span hidden use:closeOnBack={() => (setupShown ? closeSetup('back') : void back())}></span>{/if}
{#if setupShown}
<div class="admin-center-stage">
	<OwnerSetupWalkthrough {role} first={$ownerSetup === 'first'} onClose={() => closeSetup('done')} />
</div>
{:else}
<div class="admin-center-stage admin-workbench">
	<aside class="admin-sidebar" aria-label={$_('admin_stage.title')}>
		<div class="admin-sidebar-header">
			<button class="admin-back-btn" onclick={back}>
				<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M19 12H5m7 7-7-7 7-7" /></svg>
				{$_('admin_stage.back')}
			</button>
		</div>
		<div class="admin-identity"><strong>{$_('admin_stage.title')}</strong><span>{canManageServer(role) ? $_('admin_stage.community_ops') : $_('admin_stage.moderation_workspace')}</span></div>
		<nav class="admin-sidebar-nav" aria-label={$_('admin_stage.sections_label')}>
			{#each sections as item (item.id)}
				<button class="admin-nav-item" class:admin-nav-active={section === item.id} aria-current={section === item.id ? 'page' : undefined} onclick={() => navigate(item.id)}>
					<span class="admin-nav-icon" aria-hidden="true"><Icon name={icons[item.id] ?? 'gear'} /></span>
					<span class="admin-nav-label">{$_(item.labelKey)}</span>
				</button>
			{/each}
		</nav>
	</aside>
	<div class="admin-main">
		<header class="admin-topbar">
			<div class="admin-heading"><h1>{selected ? $_(selected.labelKey) : $_('admin_stage.title')}</h1><p>{selected ? $_(selected.descriptionKey) : $_('admin_stage.no_access')}</p></div>
			{#if canManageServer(role) && (section === 'overview' || section === 'runtime')}
				<div class="admin-snapshot-controls">
					<span class:stale>{snapshot.receivedAt ? (stale ? $_('admin_stage.last_snapshot') + ' ' : $_('wiki.updated') + ' ') + new Date(snapshot.receivedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : $_('admin_stage.no_snapshot_yet')}</span>
					<button class="admin-refresh" onclick={() => resource?.refresh()} disabled={snapshot.loading}>{snapshot.loading ? $_('admin_stage.refreshing') : $_('yt.refresh')}</button>
				</div>
			{/if}
		</header>
		<main class="admin-content" bind:this={content} aria-label={selected ? $_(selected.labelKey) : $_('admin_stage.title')}>
			{#if snapshot.error && (section === 'overview' || section === 'runtime')}
				<div class="admin-read-error" role="alert"><strong>{$_('admin_stage.status_unavailable')}</strong><p>{snapshot.error} {snapshot.stats ? $_('admin_stage.last_shown_below') : ''}</p></div>
			{/if}
			<div class="admin-content-inner">
				{#if section === 'overview' && role === 'owner' && $setupWaits === $activeServerUrl}
					<Notice tone="info" icon="listOrdered" title={$_('owner_setup.title')} text={$_('owner_setup.waits')} class="admin-setup-waits">
						{#snippet actions()}
							<button type="button" class="w-btn w-btn--sm" onclick={() => openOwnerSetup('first')}>{$_('owner_setup.waits_open')}</button>
							<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={skipSetup}>{$_('owner_setup.skip')}</button>
						{/snippet}
					</Notice>
				{/if}
				{#if section === 'overview'}
					<OverviewSection stats={snapshot.stats} loading={snapshot.loading} {stale} onNavigate={navigate} />
				{:else if section === 'rules'}
					{#key JSON.stringify([$activeServerUrl, accountId, role])}<ServerRulesOverview {role} onNavigate={navigate} onReviewSetup={() => openOwnerSetup('again')} />{/key}
				{:else if section === 'moderation'}
					{#key JSON.stringify([$activeServerUrl, accountId, role])}
						<!-- The reports first: they wait for somebody, the settings below them do not. -->
						<ModerationCenter />
						{#if canManageServer(role)}<CommunityRulesPanel />{/if}
						{#if canManageServer(role)}<RaidModePanel />{/if}
						{#if canManageServer(role)}<ChannelAccessPanel />{/if}
						{#if canManageServer(role)}<ReportHandlingRow />{/if}
					{/key}
				{:else if section === 'safety'}
					<SafetyRulesPanel />
				{:else if section === 'privacy'}
					{#key JSON.stringify([$activeServerUrl, accountId, role])}<PrivacyCenter /><BotActivityLogRow />{/key}
				{:else if section === 'storage'}
					{#key JSON.stringify([$activeServerUrl, accountId, role])}<DiskShareRow /><EraseDeletedFilesRow /><BotBlobDownloadsRow />{/key}
					<StorageCenter />
					{:else if section === 'infrastructure'}
						{#key JSON.stringify([$activeServerUrl, accountId, role])}<InfrastructureCenter owner={role === 'owner'} />{/key}
				{:else if section === 'runtime'}
					<ServerHealthSection health={snapshot.stats?.extra?.health} loading={snapshot.loading && !snapshot.stats} {stale} expanded />
					{#if role === 'owner'}<DowntimePanel />{/if}
				{:else if section}
				  {#key JSON.stringify([$activeServerUrl, accountId, role, section])}<AdminWorkspace section={workspaceSection} />{/key}
				{:else}
					<p class="admin-access-message" role="status">{$_('admin_stage.unavailable_note')}</p>
				{/if}
			</div>
		</main>
	</div>
</div>
{/if}
