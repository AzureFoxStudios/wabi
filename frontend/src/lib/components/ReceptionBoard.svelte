<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import { inkLogo } from '$lib/actions/inkLogo';
	import { createEventDispatcher, onMount } from 'svelte';
	import { layoutStore } from '$lib/layoutStore';
	let { mode = 'welcome' }: { mode?: 'welcome' | 'desk' } = $props();
	const dispatch = createEventDispatcher<{ openRoom: void }>();
	import { channels, currentUser } from '$lib/socket';
	import { openChannel } from '$lib/channelNavigation';
	import { serverSettings, toggleServerMutedChannelId, getActiveServerUrl } from '$lib/serverSettings';
	import { communityRulesAvailable, communityRulesOpen } from '$lib/communityRulesUi';
	import { rulesFromText } from '$lib/houseRules/ruleText';
	import { currentSavedServer } from '$lib/savedServers';
	import { activeServerUrl, getServerUrl } from '$lib/serverUrl';
	import { authSessionGeneration, getAuthToken } from '$lib/authSession';
	import { desktopServerRailPinned } from '$lib/serverNavigationPreference';
	import { channelAccessPolicyVersion } from '$lib/channelAccessPolicyVersion';
	import { resolveServerAssetUrl } from '$lib/savedServerUtils';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { channelGlyph } from '$lib/channelGlyph';
	import type { Channel } from '$lib/socket';

	type CommunityRole = { id: string; name: string; description: string; selfAssignable?: boolean };
	/** A role only staff give: shown when held, never offered as a choice. */
	const staffGiven = (role: CommunityRole) => role.selfAssignable === false;
	type GuidedRoom = { id: string; name: string; description?: string | null; roleId: string; roleIds?: string[] };
	/** The roles that open a room; one is enough. Older servers name the one. */
	const opensWith = (room: GuidedRoom) => room.roleIds ?? [room.roleId];
	const roleToPick = (room: GuidedRoom) => {
		const asked = roles.filter(role => opensWith(room).includes(role.id));
		return asked.find(role => !staffGiven(role)) ?? asked[0];
	};
	let roles: CommunityRole[] = $state([]);
	let myRoleIds: string[] = $state([]);
	/** What Welcome lists: every role a member can pick, plus the staff-given ones they hold. */
	const offeredRoles = $derived(roles.filter(role => !staffGiven(role) || myRoleIds.includes(role.id)));
	let guidedRooms: GuidedRoom[] = $state([]);
	let canChooseRoles = $state(false);
	/** Staff still have to give this person a role that opens rooms. */
	let waitingForRole = $state(false);
	let loadingGuide = $state(true);
	let guideError = $state('');
	let changingRole = $state('');
	let editingChoices = $state(false);
	let rulesText = $state('');
	/** As they were made in a list (houseRules/); a text somebody wrote by hand is shown as it is. */
	const rulesList = $derived(rulesFromText(rulesText));
	let motionAllowed = $state(false);
	let motionPaused = $state(false);
	let pageVisible = $state(true);
	let movingImageFailed = $state(false);
	let serverIconFailed = $state(false);
	const movingBackground = $derived(resolveServerAssetUrl($activeServerUrl, $currentSavedServer?.frontendMetadata?.deskBackgroundUrl));
	const stillBackground = $derived(resolveServerAssetUrl($activeServerUrl, $currentSavedServer?.frontendMetadata?.deskStillUrl) || $currentSavedServer?.effectiveBannerUrl || null);
	const displayBackground = $derived(movingBackground && motionAllowed && pageVisible && !motionPaused && !movingImageFailed ? movingBackground : stillBackground);
	const motionPreferenceKey = $derived(`wabi:desk-motion:${encodeURIComponent($activeServerUrl)}:${$currentUser?.dbUserId ?? $currentUser?.id ?? 'guest'}`);
	onMount(() => {
		const media = window.matchMedia('(prefers-reduced-motion: reduce)');
		const update = () => { motionAllowed = !media.matches; };
		update();
		media.addEventListener('change', update);
		const visibility = () => { pageVisible = !document.hidden; };
		visibility(); document.addEventListener('visibilitychange', visibility);
		return () => { media.removeEventListener('change', update); document.removeEventListener('visibilitychange', visibility); };
	});
	$effect(() => { void movingBackground; movingImageFailed = false; });
	$effect(() => { const key = motionPreferenceKey; try { motionPaused = localStorage.getItem(key) === 'paused'; } catch { motionPaused = false; } });
	function toggleMotion() {
		motionPaused = !motionPaused;
		try { localStorage.setItem(motionPreferenceKey, motionPaused ? 'paused' : 'playing'); } catch { /* local preference unavailable */ }
	}

	const generalChannel = $derived($channels.find((ch) => ch.type === 'text' && ch.name === 'general'));
	const firstRoom = $derived($channels.find(ch => ch.id === $currentSavedServer?.frontendMetadata?.deskStartingRoomId && ch.type === 'text') ?? generalChannel ?? $channels.find(ch => !['dm', 'group', 'category', 'reception', 'voice'].includes(ch.type)));
	const serverName = $derived($currentSavedServer?.effectiveName || (() => {
		try { return new URL(getServerUrl()).hostname; } catch { return 'this server'; }
	})());
	const serverDescription = $derived($currentSavedServer?.effectiveDescription || $currentSavedServer?.effectiveTagline || '');
	const welcomeText = $derived($currentSavedServer?.frontendMetadata?.deskWelcomeText?.trim() || '');
	const serverIcon = $derived($currentSavedServer?.effectiveIconUrl || null);
	$effect(() => { void serverIcon; serverIconFailed = false; });
	const posterBlocks = $derived($currentSavedServer?.frontendMetadata?.deskPosterBlocks || []);
	const helpText = $derived($currentSavedServer?.frontendMetadata?.deskHelpText?.trim() || '');
	const helpLabel = $derived($currentSavedServer?.frontendMetadata?.deskHelpLabel?.trim() || $_('rb.community_resource'));
	const resourceUrl = $derived.by(() => {
		const raw = $currentSavedServer?.frontendMetadata?.deskHelpUrl?.trim();
		if (!raw) return null;
		try {
			const url = new URL(raw, $activeServerUrl);
			return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.toString() : null;
		} catch { return null; }
	});

	function posterLink(raw: string | null | undefined): string | null {
		if (!raw) return null;
		try { const url = new URL(raw); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.toString() : null; }
		catch { return null; }
	}
	async function guideRequest(path: string, init: RequestInit = {}, server = $activeServerUrl) {
		const token = getAuthToken(server);
		if (!token) throw new Error($_('rb.sign_in_guide'));
		const response = await fetch(`${server}/api/server-center${path}`, {
			...init, credentials: 'include',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) }
		});
		const body = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(body.error || $_('rb.guide_unavailable', { values: { status: response.status } }));
		return body;
	}
	async function refreshGuide(server = $activeServerUrl) {
		const token = getAuthToken(server), generation = authSessionGeneration(server);
		loadingGuide = true; guideError = '';
		try {
			const guide = await guideRequest('/reception', {}, server);
			if (server !== $activeServerUrl || token !== getAuthToken(server) || generation !== authSessionGeneration(server)) return;
			roles = guide.roles ?? [];
			myRoleIds = guide.myRoleIds ?? [];
			guidedRooms = guide.rooms ?? [];
			canChooseRoles = Boolean(guide.canChooseRoles);
			waitingForRole = guide.waitingForRole === true;
		} catch (cause) {
			if (server === $activeServerUrl) guideError = cause instanceof Error ? cause.message : $_('rb.load_guide_failed');
		} finally { if (server === $activeServerUrl) loadingGuide = false; }
	}
	async function refreshRules(server = $activeServerUrl) {
		try {
			const result = await guideRequest('/rules', {}, server);
			if (server === $activeServerUrl) rulesText = result.rules?.text || '';
		} catch {
			if (server === $activeServerUrl) rulesText = '';
		}
	}
	async function toggleRole(roleId: string) {
		const server = $activeServerUrl;
		const token = getAuthToken(server), generation = authSessionGeneration(server);
		const next = myRoleIds.includes(roleId) ? myRoleIds.filter(id => id !== roleId) : [...myRoleIds, roleId];
		changingRole = roleId; guideError = '';
		try {
			const result = await guideRequest('/reception/roles', { method: 'PUT', body: JSON.stringify({ roleIds: next, expectedRoleIds: myRoleIds }) }, server);
			if (server !== $activeServerUrl || token !== getAuthToken(server) || generation !== authSessionGeneration(server)) return;
			myRoleIds = result.myRoleIds ?? next;
			void refreshGuide(server);
		} catch (cause) {
			if (server === $activeServerUrl && token === getAuthToken(server) && generation === authSessionGeneration(server)) {
				await refreshGuide(server);
				guideError = cause instanceof Error ? cause.message : $_('rb.save_roles_failed');
			}
		} finally { if (server === $activeServerUrl) changingRole = ''; }
	}
	$effect(() => { const server = $activeServerUrl; void $currentUser?.id; void $channelAccessPolicyVersion; roles = []; myRoleIds = []; guidedRooms = []; waitingForRole = false; rulesText = ''; void refreshGuide(server); void refreshRules(server); });

	function isHidden(channelId: string): boolean {
		const server = $serverSettings[getActiveServerUrl() || ''];
		return Array.isArray(server?.mutedChannelIds) && server.mutedChannelIds.includes(channelId);
	}

	function toggleRoom(channelId: string): void {
		toggleServerMutedChannelId(channelId);
	}

	// A room literally called "Rules" is the community's de-facto rulebook until server rules are published.
	const rulesChannel = $derived($channels.find((channel) => channel.type === 'text' && /^rules?$/i.test(channel.name.trim())));
	const canWriteRules = $derived(['owner', 'admin'].includes($currentUser?.highestRole || ''));

	function openGeneral() {
		if (firstRoom?.id) {
			openRoom(firstRoom.id);
		}
	}
	function openRoom(channelId: string) {
		openChannel(channelId);
		dispatch('openRoom');
	}
</script>

<div class="reception-board" class:desk={mode === 'desk'}>
	<div class="reception-header" class:with-artwork={Boolean(displayBackground || posterBlocks.length)}>
		{#if displayBackground}<img class="server-banner" src={shownUrl(displayBackground)} alt="" onerror={() => { if (displayBackground === movingBackground) movingImageFailed = true; }} />{/if}
		{#if movingBackground && motionAllowed}<button type="button" class="motion-button" onclick={toggleMotion} disabled={movingImageFailed}>{movingImageFailed ? $_('rb.moving_unavailable') : motionPaused ? $_('rb.play_bg') : $_('rb.pause_bg')}</button>{/if}
		{#if serverIcon && !serverIconFailed}<img class="server-icon" src={serverIcon} alt="" use:inkLogo onerror={() => serverIconFailed = true} />{:else}<span class="server-icon server-icon-fallback" aria-hidden="true">{serverName.charAt(0).toUpperCase()}</span>{/if}
		<h1>{mode === 'desk' ? $_('rb.on_server', { values: { name: serverName } }) : $_('rb.welcome', { values: { name: serverName } })}</h1>
		{#if serverDescription}<p class="server-description">{serverDescription}</p>{/if}
		{#if welcomeText}<p class="welcome-message">{welcomeText}</p>{/if}
		{#if mode === 'welcome'}<p class="reception-subtitle">{$_('rb.reception_subtitle')}</p>{/if}
		{#if posterBlocks.length}
			<div class="poster-blocks" aria-label={$_('rb.welcome_poster')}>
				{#each posterBlocks as block (block.id)}
					<div class="poster-block" style:left={`${block.x}%`} style:top={`${block.y}%`} style:width={`${block.width}%`}>
						{#if block.kind === 'text'}<p>{block.text}</p>
						{:else if block.kind === 'link'}{@const url = posterLink(block.url)}{#if url}<a href={url} target="_blank" rel="noopener noreferrer">{block.text}</a>{:else}<span>{$_('rb.resource_unavailable')}</span>{/if}
						{:else if block.kind === 'role'}{@const role = roles.find(item => item.id === block.roleId)}{#if role}<button type="button" disabled={!canChooseRoles || Boolean(changingRole) || staffGiven(role)} aria-pressed={myRoleIds.includes(role.id)} onclick={() => toggleRole(role.id)}>{block.text} · {myRoleIds.includes(role.id) ? $_('media_albums.selected') : canChooseRoles ? $_('rb.choose') : $_('rb.member_needed')}</button>{:else}<span>{$_('rb.role_unavailable')}</span>{/if}{/if}
					</div>
				{/each}
			</div>
		{/if}
	</div>

	{#if waitingForRole}
		<div class="w-notice w-notice--info" role="status"><Icon name="info" size={16} /><div><p class="w-notice__title">{$_('rb.waiting_title')}</p><p class="w-notice__text">{$_('rb.waiting_text')}</p></div></div>
	{/if}

	{#if mode === 'desk' && !editingChoices}
		<div class="desk-overview">
			{#if guideError}<p class="guide-error" role="alert">{guideError}</p>{/if}
			<section class="reception-section">
				<h2>{$_('community_rules.title')}</h2>
				{#if rulesList?.length}<ol class="rules-list">{#each rulesList.slice(0, 6) as rule (rule.id)}<li>{rule.name || rule.more}</li>{/each}</ol>
				{:else if rulesText}<p class="rules-excerpt">{rulesText.length > 320 ? `${rulesText.slice(0, 320).trimEnd()}…` : rulesText}</p>{:else}<p class="reception-hint">{$_('rb.no_rules')}{#if rulesChannel} {$_('rb.rules_room_pre')} <strong>#{rulesChannel.name}</strong> {$_('rb.rules_room_post')}{/if}</p>{/if}
				{#if !rulesText && rulesChannel}<button type="button" class="rules-button" onclick={() => openRoom(rulesChannel.id)}>{$_('rb.read_room', { values: { name: rulesChannel.name } })}</button>{/if}
				{#if !rulesText && canWriteRules}<button type="button" class="rules-button" onclick={() => layoutStore.showAdminCenterStage()}>{$_('rb.publish_rules')}</button>{/if}
				{#if $communityRulesAvailable}<button type="button" class="rules-button" onclick={() => communityRulesOpen.set(true)}>{$_('rb.read_all_rules')}</button>{/if}
			</section>
			<section class="reception-section">
				<h2>{$_('rb.your_roles')}</h2>
				{#if myRoleIds.length}<p class="reception-hint">{roles.filter(role => myRoleIds.includes(role.id)).map(role => role.name).join(', ') || $_('rb.prev_roles_gone')}</p>{:else}<p class="reception-hint">{$_('rb.no_roles_chosen')}</p>{/if}
				<button type="button" class="rules-button" onclick={() => editingChoices = true}>{$_('rb.manage_roles')}</button>
			</section>
			<section class="reception-section desk-room-section">
				<h2>{$_('rb.rooms_sidebar')}</h2><p class="reception-hint">{$_('rb.rooms_sidebar_desc')}</p>
				{#if $channels.filter(ch => !['dm', 'group', 'category', 'reception'].includes(ch.type)).length === 0}<p class="reception-hint">{$_('rb.no_rooms')}</p>{/if}
				<div class="room-list">
					{#each $channels as ch (ch.id)}
						{#if !['dm', 'group', 'category', 'reception'].includes(ch.type)}
							<div class="room-row" class:room-row-off={isHidden(ch.id)}><span class="room-name">{#if channelGlyph(ch.type)}<Icon name={channelGlyph(ch.type)} size={14} />{:else}<span class="room-hash" aria-hidden="true">#</span>{/if}{ch.name}{#if ch.description}<small>{ch.description}</small>{/if}</span><button type="button" class="room-switch" role="switch" aria-checked={!isHidden(ch.id)} aria-label={$_('rb.show_in_sidebar', { values: { name: ch.name } })} onclick={() => toggleRoom(ch.id)}><span class="switch-track" aria-hidden="true"></span><span>{isHidden(ch.id) ? $_('audio_settings.off') : $_('audio_settings.on')}</span></button></div>
						{/if}
					{/each}
				</div>
				{#if guidedRooms.filter(room => !$channels.some(channel => channel.id === room.id)).length}
					<h3>{$_('rb.other_rooms')}</h3>
					<div class="room-list">
						{#each guidedRooms.filter(room => !$channels.some(channel => channel.id === room.id)) as room (room.id)}
							<div class="room-row room-row-off"><span class="room-name">#{room.name}{#if room.description}<small>{room.description}</small>{/if}</span><span class="room-status">{$_('rb.choose_to_open', { values: { role: roleToPick(room)?.name || $_('rb.a_role') } })}</span></div>
						{/each}
					</div>
				{/if}
				</section>
			<section class="reception-section">
				<h2>{$_('rb.need_hand')}</h2>
				<p class="reception-hint">{helpText || $_('rb.help_default')}</p>
				{#if resourceUrl}<a href={resourceUrl} target="_blank" rel="noopener noreferrer">{helpLabel}</a>{/if}
				{#if $communityRulesAvailable}<button type="button" class="rules-button" onclick={() => communityRulesOpen.set(true)}>{$_('rb.open_rules_help')}</button>{/if}
			</section>
		</div>
	{:else}
	<div class="reception-body">
		<section class="reception-section">
			<h2>{$_('rb.before_jump')}</h2>
			<p class="reception-hint">{$_('rb.before_jump_desc')}</p>
			{#if $communityRulesAvailable}<button type="button" class="rules-button" onclick={() => communityRulesOpen.set(true)}>{$_('rb.read_server_rules')}</button>{/if}
		</section>

		<section class="reception-section">
			<h2>{$_('rb.find_role')}</h2>
			<p class="reception-hint">{$_('rb.find_role_desc')}</p>
			{#if guideError}<p class="guide-error" role="alert">{guideError}</p>{/if}
			{#if loadingGuide}<p>{$_('rb.loading_guide')}</p>{:else if offeredRoles.length === 0}<p class="reception-empty">{$_(waitingForRole ? 'rb.waiting_no_choice' : 'rb.no_newcomer_roles')}</p>{:else}
				<div class="role-list">
					{#each offeredRoles as role (role.id)}
						<div class="role-card">
							<div><strong>{role.name}</strong>{#if role.description}<p>{role.description}</p>{/if}
								{#if guidedRooms.some(room => opensWith(room).includes(role.id))}<p class="reception-hint">{$_('rb.role_opens')}</p>{/if}
								{#each guidedRooms.filter(room => opensWith(room).includes(role.id)) as room (room.id)}
									<div class="guided-room"><span>#{room.name}</span>{#if room.description}<small>{room.description}</small>{/if}{#if myRoleIds.includes(role.id) && $channels.some(channel => channel.id === room.id)}<button type="button" onclick={() => openRoom(room.id)}>{$_('rb.open_room')}</button>{/if}</div>
								{/each}
							</div>
							{#if staffGiven(role)}<span class="role-given">{$_('rb.given_by_staff')}</span>{:else}<button type="button" onclick={() => toggleRole(role.id)} disabled={!canChooseRoles || Boolean(changingRole)} aria-pressed={myRoleIds.includes(role.id)}>{myRoleIds.includes(role.id) ? $_('rb.leave_role') : $_('rb.choose_role')}</button>{/if}
						</div>
					{/each}
				</div>
				{#if !canChooseRoles}<p class="reception-hint">{$_('rb.sign_in_choose')}</p>{/if}
			{/if}
			<button type="button" class="refresh-guide" onclick={() => refreshGuide()}>{$_('rb.refresh_guide')}</button>
		</section>

		<section class="reception-section view-section">
			<h2>{$_('rb.shape_view')}</h2>
			<p class="reception-hint">{$_('rb.shape_view_desc')}</p>
			<label class="rail-choice"><input type="checkbox" class="w-check" checked={$desktopServerRailPinned} onchange={event => desktopServerRailPinned.set(event.currentTarget.checked)} /><span>{$_('rb.rail')} <small>{$_('rb.rail_desc')}</small></span></label>
			<div class="room-list">
				{#each $channels as ch (ch.id)}
					{#if !['dm', 'group', 'category', 'reception'].includes(ch.type)}
						<button
							type="button"
							class="room-row"
							class:room-row-off={isHidden(ch.id)}
							role="switch" aria-checked={!isHidden(ch.id)} aria-label={$_('rb.show_in_sidebar', { values: { name: ch.name } })}
							onclick={() => toggleRoom(ch.id)}
						>
							<span class="room-name">{#if channelGlyph(ch.type)}<Icon name={channelGlyph(ch.type)} size={14} />{:else}<span class="room-hash" aria-hidden="true">#</span>{/if}{ch.name}{#if ch.description}<small>{ch.description}</small>{/if}</span>
							<span class="switch-track" aria-hidden="true"></span><span class="room-status">{isHidden(ch.id) ? $_('audio_settings.off') : $_('audio_settings.on')}</span>
						</button>
					{/if}
				{/each}
			</div>
		</section>
	</div>
	{/if}

	<div class="reception-footer">
		{#if mode === 'desk'}
			{#if editingChoices}<button type="button" class="primary" onclick={() => editingChoices = false}>{$_('login.wizard.step_done')}</button>{/if}
		{:else}<button type="button" class="primary" onclick={openGeneral} disabled={!firstRoom}>{$_('rb.show_server')}</button>{/if}
	</div>
</div>

<style>
	/* A page, not a set of cards: sections are ruled apart, rooms and roles are rows. */
	.reception-board {
		container-type: inline-size;
		display: flex;
		flex-direction: column;
		gap: 40px;
		width: 100%;
		max-width: 960px;
		min-height: 100%;
		color: var(--w-text);
		font: var(--w-t-ui);
	}
	:where(.reception-board) :where(h1, h2, h3, p) {
		margin: 0;
	}
	.reception-header h1 {
		font: var(--w-t-display);
		text-wrap: balance;
	}
	.server-icon {
		display: block;
		width: 48px;
		height: 48px;
		margin-bottom: 20px;
		border-radius: var(--radius-lg);
		object-fit: cover;
	}
	.server-icon-fallback {
		display: grid;
		place-items: center;
		border: var(--w-bw) solid var(--w-line-strong);
		color: var(--w-sig);
		font: var(--w-t-title);
	}
	.server-description {
		margin-top: 12px;
		font: var(--w-t-read);
	}
	.welcome-message {
		max-width: var(--w-measure);
		margin-top: 12px;
		font: var(--w-t-read);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.reception-subtitle {
		margin-top: 8px;
		color: var(--w-mute);
	}

	/* The community's own picture: the text on it needs its own light, whatever the theme. */
	.reception-header.with-artwork {
		position: relative;
		isolation: isolate;
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		justify-content: flex-end;
		min-height: clamp(280px, 42cqi, 460px);
		padding: clamp(20px, 4cqi, 36px);
		overflow: hidden;
		border-radius: var(--radius-lg);
		background: var(--w-sink);
		color: white;
	}
	.reception-header.with-artwork::before {
		content: '';
		position: absolute;
		inset: 0;
		z-index: -1;
		background: linear-gradient(0deg, color-mix(in srgb, black 84%, transparent), color-mix(in srgb, black 20%, transparent) 70%);
	}
	.with-artwork .reception-subtitle {
		color: inherit;
	}
	.server-banner {
		position: absolute;
		inset: 0;
		z-index: -2;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.motion-button {
		position: absolute;
		top: 12px;
		right: 12px;
		z-index: 1;
	}
	.poster-blocks {
		position: absolute;
		inset: 0;
		z-index: 1;
		pointer-events: none;
	}
	.poster-block {
		position: absolute;
		min-width: 0;
		padding: 8px 12px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background: var(--w-bg2);
		color: var(--w-text);
		overflow-wrap: anywhere;
		pointer-events: auto;
	}
	.poster-block :is(a, button) {
		padding: 0;
		border: 0;
		background: none;
		color: var(--w-accent);
		font: inherit;
		text-align: start;
		text-decoration: underline;
		text-underline-offset: 3px;
		cursor: pointer;
	}
	.poster-block button:disabled {
		color: var(--w-faint);
		text-decoration: none;
		cursor: default;
	}

	.reception-body,
	.desk-overview {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
		gap: 40px 48px;
		align-content: start;
	}
	.view-section,
	.desk-room-section {
		grid-column: 1 / -1;
	}
	.reception-section {
		min-width: 0;
		padding-top: 16px;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.reception-section h2 {
		margin-bottom: 8px;
		font: var(--w-t-heading);
	}
	.reception-section h3 {
		margin: 24px 0 4px;
		color: var(--w-mute);
		font: var(--w-t-kicker);
		letter-spacing: 0.12em;
		text-transform: uppercase;
	}
	.reception-hint,
	.reception-empty {
		max-width: var(--w-measure);
		color: var(--w-mute);
		text-wrap: pretty;
	}
	.reception-empty {
		margin-top: 12px;
	}
	.reception-section a {
		color: var(--w-accent);
		text-underline-offset: 3px;
	}
	.rules-list { display: grid; gap: 4px; max-width: var(--w-measure); margin: 0; padding-left: 1.5em; font: var(--w-t-read); overflow-wrap: anywhere; }
	.rules-excerpt {
		max-width: var(--w-measure);
		font: var(--w-t-read);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.guide-error {
		color: var(--w-danger);
	}

	/* The page's one button style: a quiet outline. The way in is the primary, once, at the end. */
	:is(.rules-button, .refresh-guide, .motion-button, .role-card > button) {
		flex: none;
		height: 32px;
		padding: 0 12px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--w-text);
		font: var(--w-t-label);
		cursor: pointer;
		transition: background-color var(--w-dur-1) var(--w-ease);
	}
	.motion-button {
		background: var(--w-bg2);
	}
	:is(.rules-button, .refresh-guide) {
		margin-top: 16px;
		margin-right: 8px;
	}
	:is(.rules-button, .refresh-guide, .motion-button, .role-card > button):hover:not(:disabled) {
		background: var(--w-raise);
	}
	.role-card > button[aria-pressed='true'] {
		background: var(--w-raise);
		color: var(--w-sig);
	}
	button:disabled {
		opacity: 0.5;
		cursor: default;
	}
	:is(button, a, .rail-choice input):focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}

	/* ---------- roles and rooms: rows with a hairline between ---------- */
	.role-list,
	.room-list {
		margin-top: 12px;
	}
	.role-card {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 16px;
		padding: 12px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.role-card strong {
		font: var(--w-t-label);
	}
	.role-card p,
	.role-given {
		margin-top: 2px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.role-given {
		flex: none;
	}
	.guided-room {
		display: grid;
		gap: 2px;
		margin-top: 8px;
		font: var(--w-t-small);
	}
	.guided-room button {
		justify-self: start;
		padding: 2px 0;
		border: 0;
		background: none;
		color: var(--w-accent);
		font: inherit;
		cursor: pointer;
	}
	.guided-room small,
	.room-name small,
	.rail-choice small {
		display: block;
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.rail-choice {
		display: flex;
		align-items: flex-start;
		gap: 12px;
		margin-top: 16px;
		cursor: pointer;
	}
	.rail-choice input {
		flex: none;
		margin: 2px 0 0;
	}
	.room-row {
		display: flex;
		align-items: center;
		gap: 12px;
		box-sizing: border-box;
		width: 100%;
		min-height: 44px;
		padding: 6px 0;
		border: 0;
		border-bottom: var(--w-bw) solid var(--w-line);
		background: none;
		color: var(--w-text);
		font: var(--w-t-ui);
		text-align: start;
	}
	button.room-row {
		cursor: pointer;
	}
	.room-name {
		display: grid;
		grid-template-columns: 16px minmax(0, 1fr);
		column-gap: 12px;
		align-items: center;
		flex: 1;
		min-width: 0;
	}
	.room-name small {
		grid-column: 2;
	}
	.room-name > :global(svg),
	.room-hash {
		justify-self: center;
		color: var(--w-mute);
	}
	.room-row-off .room-name {
		color: var(--w-faint);
	}
	.room-status,
	.room-switch {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.room-status {
		min-width: 24px;
	}
	.room-switch {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 0;
		border: 0;
		background: none;
		cursor: pointer;
	}
	.room-switch > span:last-child {
		min-width: 24px;
		text-align: start;
	}
	.switch-track {
		position: relative;
		flex: none;
		width: 32px;
		height: 18px;
		border-radius: 9px;
		background: var(--w-line-strong);
		transition: background-color var(--w-dur-1) var(--w-ease);
	}
	.switch-track::after {
		content: '';
		position: absolute;
		top: 2px;
		left: 2px;
		width: 14px;
		height: 14px;
		border-radius: 50%;
		background: var(--w-bg);
		transition: translate var(--w-dur-1) var(--w-ease);
	}
	[aria-checked='true'] .switch-track {
		background: var(--w-accent);
	}
	[aria-checked='true'] .switch-track::after {
		translate: 14px 0;
	}

	.reception-footer {
		padding-bottom: 32px;
	}
	.primary {
		height: 40px;
		padding: 0 20px;
		border: 0;
		border-radius: var(--radius-md);
		background: var(--w-text);
		color: var(--w-bg);
		font: var(--w-t-label);
		cursor: pointer;
	}

	@container (max-width: 700px) {
		.reception-body,
		.desk-overview {
			grid-template-columns: minmax(0, 1fr);
			gap: 32px;
		}
		.poster-blocks {
			position: static;
			display: grid;
			gap: 8px;
			width: 100%;
			margin-top: 16px;
		}
		.poster-block {
			position: static;
			width: auto !important; /* over the poster's inline place */
		}
	}
</style>
