<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import { createEventDispatcher, onMount } from 'svelte';
	import { layoutStore } from '$lib/layoutStore';
	let { mode = 'welcome' }: { mode?: 'welcome' | 'desk' } = $props();
	const dispatch = createEventDispatcher<{ openRoom: void }>();
	import { channels, currentUser } from '$lib/socket';
	import { openChannel } from '$lib/channelNavigation';
	import { serverSettings, toggleServerMutedChannelId, getActiveServerUrl } from '$lib/serverSettings';
	import { communityRulesAvailable, communityRulesOpen } from '$lib/communityRulesUi';
	import { currentSavedServer } from '$lib/savedServers';
	import { activeServerUrl, getServerUrl } from '$lib/serverUrl';
	import { authSessionGeneration, getAuthToken } from '$lib/authSession';
	import { desktopServerRailPinned } from '$lib/serverNavigationPreference';
	import { channelAccessPolicyVersion } from '$lib/channelAccessPolicyVersion';
	import { resolveServerAssetUrl } from '$lib/savedServerUtils';
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import type { Channel } from '$lib/socket';

	// Leading glyph per kind (spec §6, as UnifiedChannelList.channelGlyph): a text channel typesets
	// '#', every other kind its own icon. Without this a voice room read as "#general" too.
	function roomGlyph(ch: Channel): IconName | null {
		switch ((ch.type as string | undefined) || 'text') {
			case 'voice': return 'voice';
			case 'gallery': return 'image';
			case 'forum': return 'forum';
			case 'wiki': return 'book';
			case 'lore': return 'box';
			case 'planning': return 'columns';
			default: return null;
		}
	}

	type CommunityRole = { id: string; name: string; description: string; selfAssignable?: boolean };
	/** A role only staff give: shown when held, never offered as a choice. */
	const staffGiven = (role: CommunityRole) => role.selfAssignable === false;
	type GuidedRoom = { id: string; name: string; description?: string | null; roleId: string };
	let roles: CommunityRole[] = $state([]);
	let myRoleIds: string[] = $state([]);
	/** What Welcome lists: every role a member can pick, plus the staff-given ones they hold. */
	const offeredRoles = $derived(roles.filter(role => !staffGiven(role) || myRoleIds.includes(role.id)));
	let guidedRooms: GuidedRoom[] = $state([]);
	let canChooseRoles = $state(false);
	let loadingGuide = $state(true);
	let guideError = $state('');
	let changingRole = $state('');
	let editingChoices = $state(false);
	let rulesText = $state('');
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
	$effect(() => { const server = $activeServerUrl; void $currentUser?.id; void $channelAccessPolicyVersion; roles = []; myRoleIds = []; guidedRooms = []; rulesText = ''; void refreshGuide(server); void refreshRules(server); });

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
		{#if serverIcon && !serverIconFailed}<img class="server-icon" src={serverIcon} alt="" onerror={() => serverIconFailed = true} />{:else}<span class="server-icon server-icon-fallback" aria-hidden="true">{serverName.charAt(0).toUpperCase()}</span>{/if}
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

	{#if mode === 'desk' && !editingChoices}
		<div class="desk-overview">
			{#if guideError}<p class="guide-error" role="alert">{guideError}</p>{/if}
			<section class="reception-section">
				<h2>{$_('community_rules.title')}</h2>
				{#if rulesText}<p class="rules-excerpt">{rulesText.length > 320 ? `${rulesText.slice(0, 320).trimEnd()}…` : rulesText}</p>{:else}<p class="reception-hint">{$_('rb.no_rules')}{#if rulesChannel} {$_('rb.rules_room_pre')} <strong>#{rulesChannel.name}</strong> {$_('rb.rules_room_post')}{/if}</p>{/if}
				{#if !rulesText && rulesChannel}<button type="button" class="rules-button" onclick={() => openRoom(rulesChannel.id)}>{$_('rb.read_room', { values: { name: rulesChannel.name } })}</button>{/if}
				{#if !rulesText && canWriteRules}<button type="button" class="rules-button" onclick={() => layoutStore.showAdminCenterStage()}>{$_('rb.publish_rules')}</button>{/if}
				{#if $communityRulesAvailable}<button type="button" class="rules-button" onclick={() => communityRulesOpen.set(true)}>{$_('rb.read_all_rules')}</button>{/if}
			</section>
			<section class="reception-section">
				<h2>{$_('rb.your_roles')}</h2>
				<button type="button" class="rules-button" onclick={() => editingChoices = true}>{$_('rb.manage_roles')}</button>
				{#if myRoleIds.length}<p class="reception-hint">{roles.filter(role => myRoleIds.includes(role.id)).map(role => role.name).join(', ') || $_('rb.prev_roles_gone')}</p>{:else}<p class="reception-hint">{$_('rb.no_roles_chosen')}</p>{/if}
			</section>
			<section class="reception-section desk-room-section">
				<h2>{$_('rb.rooms_sidebar')}</h2><p class="reception-hint">{$_('rb.rooms_sidebar_desc')}</p>
				{#if $channels.filter(ch => !['dm', 'group', 'category', 'reception'].includes(ch.type)).length === 0}<p class="reception-hint">{$_('rb.no_rooms')}</p>{/if}
				<div class="room-list">
					{#each $channels as ch (ch.id)}
						{#if !['dm', 'group', 'category', 'reception'].includes(ch.type)}
							<div class="room-row" class:room-row-off={isHidden(ch.id)}><span class="room-name">{#if roomGlyph(ch)}<Icon name={roomGlyph(ch)} size={14} />{:else}<span class="room-hash" aria-hidden="true">#</span>{/if}{ch.name}{#if ch.description}<small>{ch.description}</small>{/if}</span><button type="button" class="room-switch" role="switch" aria-checked={!isHidden(ch.id)} aria-label={$_('rb.show_in_sidebar', { values: { name: ch.name } })} onclick={() => toggleRoom(ch.id)}><span class="switch-track" aria-hidden="true"></span><span>{isHidden(ch.id) ? $_('audio_settings.off') : $_('audio_settings.on')}</span></button></div>
						{/if}
					{/each}
				</div>
				{#if guidedRooms.filter(room => !$channels.some(channel => channel.id === room.id)).length}
					<h3>{$_('rb.other_rooms')}</h3>
					<div class="room-list">
						{#each guidedRooms.filter(room => !$channels.some(channel => channel.id === room.id)) as room (room.id)}
							<div class="room-row room-row-off"><span class="room-name">#{room.name}{#if room.description}<small>{room.description}</small>{/if}</span><span class="room-status">{$_('rb.choose_to_open', { values: { role: roles.find(role => role.id === room.roleId)?.name || $_('rb.a_role') } })}</span></div>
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
			{#if loadingGuide}<p>{$_('rb.loading_guide')}</p>{:else if offeredRoles.length === 0}<p class="reception-empty">{$_('rb.no_newcomer_roles')}</p>{:else}
				<div class="role-list">
					{#each offeredRoles as role (role.id)}
						<div class="role-card">
							<div><strong>{role.name}</strong>{#if role.description}<p>{role.description}</p>{/if}
								{#if guidedRooms.some(room => room.roleId === role.id)}<p class="reception-hint">{$_('rb.role_opens')}</p>{/if}
								{#each guidedRooms.filter(room => room.roleId === role.id) as room (room.id)}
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
			<label class="rail-choice"><input type="checkbox" checked={$desktopServerRailPinned} onchange={event => desktopServerRailPinned.set(event.currentTarget.checked)} /><span>{$_('rb.rail')} <small>{$_('rb.rail_desc')}</small></span></label>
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
							<span class="room-name">{#if roomGlyph(ch)}<Icon name={roomGlyph(ch)} size={14} />{:else}<span class="room-hash" aria-hidden="true">#</span>{/if}{ch.name}{#if ch.description}<small>{ch.description}</small>{/if}</span>
							<span class="switch-track" class:enabled={!isHidden(ch.id)} aria-hidden="true"></span><span class="room-status">{isHidden(ch.id) ? $_('audio_settings.off') : $_('audio_settings.on')}</span>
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
	.reception-board {
		display: grid;
		container-type: inline-size;
		grid-template-rows: auto 1fr auto;
		min-height: 100%;
		padding: 0;
		gap: 32px;
	}
	.reception-header h1 {
		margin: 0;
		font-size: clamp(32px, 5cqi, 64px);
		line-height: 1.1;
	}
	.reception-header.with-artwork{position:relative;isolation:isolate;display:flex;flex-direction:column;align-items:flex-start;justify-content:flex-end;min-height:clamp(300px,45cqi,520px);padding:clamp(18px,3vw,32px);overflow:hidden;border-radius:var(--radius-lg);background:var(--surface-sunken)}
	.reception-header.with-artwork::before{content:'';position:absolute;inset:0;z-index:-1;background:linear-gradient(0deg,rgba(0,0,0,.86),rgba(0,0,0,.34) 65%,rgba(0,0,0,.16))}
	.server-banner{position:absolute;inset:0;z-index:-2;width:100%;height:100%;object-fit:cover}
	.with-artwork :is(h1,.server-description,.reception-subtitle){color:#fff;text-shadow:0 1px 3px rgba(0,0,0,.65)}
	.welcome-message{white-space:pre-wrap;line-height:1.6;max-width:70ch;overflow-wrap:anywhere}.with-artwork .welcome-message{color:#fff;text-shadow:0 1px 3px rgba(0,0,0,.65)}
	.poster-blocks{position:absolute;inset:0;z-index:1;pointer-events:none}.poster-block{position:absolute;pointer-events:auto;min-width:0;padding:8px 10px;background:color-mix(in srgb,var(--surface-base) 92%,transparent);color:var(--text-primary);border:1px solid var(--border-default);border-radius:var(--radius-md);box-shadow:0 2px 10px rgba(0,0,0,.22)}.poster-block p{margin:0;overflow-wrap:anywhere}.poster-block :is(a,button){font:inherit;color:var(--accent-primary);overflow-wrap:anywhere}.poster-block button{border:0;background:transparent;cursor:pointer}.poster-block button:disabled{opacity:.7;cursor:default}
	@media(max-width:700px){.poster-blocks{position:relative;inset:auto;display:grid;gap:8px;width:100%;pointer-events:auto;margin-top:14px}.poster-block{position:static;width:auto!important}.reception-header.with-artwork{min-height:220px}}
	@container(max-width:700px){.reception-body,.desk-overview{grid-template-columns:1fr}.view-section,.desk-room-section{grid-column:auto}.poster-blocks{position:relative;inset:auto;display:grid;gap:8px;width:100%;pointer-events:auto;margin-top:14px}.poster-block{position:static;width:auto!important}}
	.motion-button{position:absolute;top:12px;right:12px;z-index:1;padding:6px 10px;border:1px solid var(--border-default);border-radius:var(--radius-md);background:var(--surface-base);color:var(--text-primary);font:inherit;cursor:pointer}
	.desk{width:100%;margin:0}
	.desk-overview{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:18px;align-content:start}
	.desk-room-section{grid-column:1/-1}
	.rules-excerpt{white-space:pre-wrap;line-height:1.6;color:var(--text-primary);overflow-wrap:anywhere}
	.edit-choices{grid-column:1/-1;justify-self:start;align-self:start;padding:10px 14px;border:1px solid var(--border-default);border-radius:var(--radius-md);background:var(--surface-raised);color:var(--text-primary);font:inherit;cursor:pointer}
	.desk-overview .room-row{border:1px solid var(--border-default);cursor:default}
	.server-icon{width:56px;height:56px;border-radius:15px;object-fit:cover;margin-bottom:12px}.server-icon-fallback{display:grid;place-items:center;background:var(--accent-primary);color:var(--text-on-accent,white);font-weight:700;font-size:1.5rem}
	.server-description{margin:8px 0 0;color:var(--text-primary)}
	.reception-subtitle {
		margin: 8px 0 0;
		color: #b9bbbe;
	}
	.reception-body {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
		gap: 24px;
		align-content: start;
	}
	.view-section{grid-column:1 / -1}
	.reception-section h2 {
		margin: 0 0 12px;
		font-size: 16px;
	}
	.chip-row {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.chip {
		appearance: none;
		border: 1px solid var(--w-line-strong, var(--border-default));
		background: var(--w-bg2, var(--surface-base));
		color: var(--text-primary);
		padding: 8px 12px;
		border-radius: 9999px;
		cursor: pointer;
	}
	.chip-on {
		background: var(--w-accent, var(--accent-primary));
		border-color: var(--w-accent, var(--accent-primary));
		color: var(--w-on-accent, #fff);
	}
	.reception-empty {
		color: var(--w-mute, var(--text-secondary));
		font-size: 13px;
	}
	.role-list{display:grid;gap:10px;margin-top:15px}
	.role-card{display:flex;justify-content:space-between;align-items:start;gap:12px;padding:14px;border:1px solid var(--border-default);border-radius:12px;background:var(--surface-raised)}
	.role-card p{margin:5px 0;color:var(--text-secondary);font-size:.85rem}
	.role-given{flex:none;color:var(--text-secondary);font-size:.85rem}
	.role-card button,.refresh-guide{flex:none;padding:8px 11px;border:1px solid var(--border-default);border-radius:9px;background:var(--surface-base);color:var(--text-primary);cursor:pointer}
	.role-card button[aria-pressed="true"]{background:var(--accent-primary);color:var(--text-on-accent,white);border-color:transparent}
	.role-card button:disabled{opacity:.55;cursor:not-allowed}.refresh-guide{margin-top:12px}
	.guided-room{display:grid;gap:3px;margin-top:9px;font-size:.82rem}.guided-room small,.room-name small{display:block;color:var(--text-secondary);font-size:.76rem;font-weight:400}
	.guided-room button{justify-self:start;margin-top:3px;border:0;background:none;color:var(--accent-primary);padding:3px 0;cursor:pointer}
	.guide-error{color:var(--danger)}
	.rail-choice{display:flex;align-items:center;gap:10px;margin:15px 0;padding:10px 12px;border:1px solid var(--border-default);border-radius:10px;background:var(--surface-raised);cursor:pointer}.rail-choice input{width:17px;height:17px}.rail-choice small{display:block;color:var(--text-secondary);font-size:.77rem;margin-top:3px}
	.room-list {
		display: grid;
		gap: 8px;
	}
	.room-row {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: 10px 12px;
		border-radius: 8px;
		background: var(--surface-base);
		color: var(--text-primary);
		width: 100%;
		text-align: left;
		cursor: pointer;
	}
	.room-row-off {
		opacity: 0.7;
	}
	.room-status {
		font-size: 12px;
		opacity: 0.8;
	}
	.reception-footer {
		display: flex;
		justify-content: flex-end;
	}
	.primary {
		appearance: none;
		border: none;
		background: var(--w-text, var(--text-heading));
		color: var(--w-bg, var(--surface-base));
		padding: 12px 18px;
		border-radius: 8px;
		cursor: pointer;
		font-weight: 600;
	}
	.rules-button{appearance:none;border:1px solid var(--w-line-strong,var(--border-default));border-radius:9px;background:transparent;color:var(--w-text,var(--text-heading));padding:10px 13px;cursor:pointer}
	@media(max-width:720px){.reception-body,.desk-overview{grid-template-columns:1fr}.view-section,.desk-room-section{grid-column:auto}.role-card{flex-direction:column}.role-card button{align-self:flex-start}}
	.room-name { min-width: 0; flex: 1; overflow-wrap: anywhere; }
	/* The leading kind glyph (# for text, an icon for voice/forum/wiki/…) sits on the name's line. */
	.room-name > :is(svg, .room-hash) { margin-right: 4px; vertical-align: -2px; color: var(--w-faint, var(--text-secondary)); }
	.room-name > .room-hash { margin-right: 2px; vertical-align: baseline; }
	.room-row { gap: 16px; border: 1px solid var(--border-default); }
	.room-row-off { opacity: 1; }
	.room-switch { display: inline-flex; align-items: center; gap: 10px; min-height: 44px; flex: none; border: 0; background: transparent; color: var(--text-secondary); font: inherit; cursor: pointer; }
	.switch-track { display: inline-block; width: 40px; height: 24px; flex: none; padding: 3px; box-sizing: border-box; border-radius: var(--radius-full); background: var(--text-muted); }
	.switch-track::after { content: ''; display: block; width: 18px; height: 18px; border-radius: 50%; background: var(--surface-app); transition: transform 150ms ease; }
	.room-switch[aria-checked="true"] .switch-track, .switch-track.enabled { background: var(--accent-primary); }
	.room-switch[aria-checked="true"] .switch-track::after, .switch-track.enabled::after { transform: translateX(16px); background: var(--text-on-accent, white); }
	.room-switch:focus-visible { outline: 2px solid var(--accent-primary); outline-offset: 2px; border-radius: var(--radius-sm); }
</style>
