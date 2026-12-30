<!--
	Channel settings (design contract §7.13, §8.9): a BaseModal lg (760) with a fixed title row,
	a scrolling body and a footer that stays put.

	- General · Permissions · Retention as a vertical segmented tablist on the left. Retention only
	  exists where a chat stream keeps messages.
	- Settings rows (.w-srow) with switches; permission rows wear the seal glyph (§5.1: the seal is
	  for who can open or change something). The danger zone ends General as a hairline section
	  with outlined danger buttons; it never wears the seal.
	- One Save path: the footer's "Save changes" sends everything, the message lifetime included.
	  Confirms go through confirmAction, errors render inline where the action happened.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { createEventDispatcher, onDestroy, onMount, tick } from 'svelte';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentRetentionFromPrivacy, explicitRetentionUpdate } from '$lib/retentionDisplay';
	import { get } from 'svelte/store';
	import type { Channel, VoiceChannelSettings } from '$lib/socket';
	import { currentUser, channels } from '$lib/socket';
	import { getLoreBinding, setLoreBinding, deleteLoreBinding, parseLoreChannelId } from '$lib/api/lore';
	import { getAuthToken } from '$lib/authSession';
	import { hasAddonCapability } from '$lib/addonInventory';
	import { getSocket, connected } from '$lib/socketConnection';
	import { confirmAction } from '$lib/confirm';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import PickList from '$lib/components/ui/PickList.svelte';
	import Switch from '$lib/components/ui/Switch.svelte';
	import RoleAccessPicker from './RoleAccessPicker.svelte';
	import { canMarkRooms, effectiveChoice, loadRoomAiSpace, markWarning, planSave, roomChoiceOptions, saveProblem, saveRoomAiSpace, type RoomAiSpace, type RoomChoice } from '$lib/aiSpaceChoice';
	import { loadAnnouncementAis, pickedIds, samePicked, saveAnnouncementAis, type AnnouncementAi } from '$lib/announcementAis';
	import {
		OPEN_TO_ALL,
		roomAccess,
		sameAccess,
		type RoomAccess,
		canManageChannel,
		channelDraftDirty,
		channelSettingsNote,
		channelSettingsTabs,
		channelSettingsTitle,
		effectiveEntryMode,
		effectiveListenOnlySpeakers,
		entryModeChoices,
		hasChannelGate,
		isChatLikeKind,
		listenOnlySpeakerChoices,
		nextTab,
		persistToggleTab,
		retentionChoiceFor,
		retentionOptions,
		retentionProblem,
		type RetentionProblem,
		retentionValue,
		type ChannelDraftBaseline,
		type ChannelSettingsTab,
		type RetentionChoice
	} from './channelSettingsModel';
	import { inRuns, runsOf } from '$lib/historyRuns';
	import { canDeleteCommunityChannel } from '$lib/channelDeletionPolicy';
	import { LIVE_RETENTION, isLiveRetention, type MessageRetentionDuration } from '../../../../../shared/messageRetention.js';

	export let channel: Channel;
	export let canTogglePersistMessages = false;
	export let canManageWatchQueue = false;
	export let canManageVoiceSettings = false;
	/** The owner: only they choose "only the owner speaks", or leave it. */
	export let canSetOwnerOnlySpeakers = false;

	const dispatch = createEventDispatcher<{
		close: void;
		delete: { channel: Channel };
		save: {
			channelId: string;
			updates: {
				autoDeleteAfter?: MessageRetentionDuration | null;
				persistMessages?: boolean;
				description: string;
				name: string;
				watchQueueEnabled?: boolean;
				forceSpoiler?: boolean;
				voiceSettings?: VoiceChannelSettings;
			};
		};
	}>();

	const uid = `cs-${Math.random().toString(36).slice(2, 8)}`;
	const formId = `${uid}-form`;
	$: RETENTION_OPTIONS = retentionOptions($_);

	// ---------------------------------------------------------------- who may do what
	$: isStaff = canManageChannel($currentUser?.highestRole);
	// Clearing reaches every author at once, so the server allows only its owner.
	$: canClearMessages = $currentUser?.highestRole === 'owner';
	// The owner, or an admin while the owner's switch allows it.
	$: canDeleteChannel = $canDeleteCommunityChannel && channel.id !== 'general' && channel.id !== 'voice';

	$: channelKind = (channel.type || 'text') as string;
	$: isWikiChannel = channelKind === 'wiki';
	$: isForumChannel = channelKind === 'forum';
	$: isGalleryChannel = channelKind === 'gallery';
	$: isVoiceChannel = channelKind === 'voice';
	$: isFolder = channelKind === 'category';
	$: isChatLikeChannel = isChatLikeKind(channelKind);
	$: isConversation = channelKind === 'dm' || channelKind === 'group';
	$: settingsTitle = channelSettingsTitle(channelKind, $_);
	$: placeName = channelSettingsNote(channelKind, channel.name);
	$: kindNoun = isFolder ? $_('chan_sidebar.noun_folder') : isVoiceChannel ? $_('chset.noun_room') : $_('chan_sidebar.word_channel_one');
	$: tabs = channelSettingsTabs(channelKind, $_);
	/** Which section holds the offline-copies switch for this kind (null: none). */
	$: persistTab = canTogglePersistMessages ? persistToggleTab(channelKind) : null;

	// ---------------------------------------------------------------- tabs
	/** The section it opens on. */
	export let startTab: ChannelSettingsTab = 'general';
	let activeTab: ChannelSettingsTab = startTab;
	$: if (!tabs.some((tab) => tab.id === activeTab)) activeTab = 'general';
	const tabButtons: Record<string, HTMLButtonElement | null> = {};

	function selectTab(id: ChannelSettingsTab): void {
		activeTab = id;
		if (id === 'permissions') {
			ensureGateLoaded();
			ensureAiSpaceLoaded();
			ensurePostersLoaded();
		}
	}

	/** At 640px and under the tablist is a row (see the style block); say so to assistive tech. */
	let tabsHorizontal = false;
	onMount(() => selectTab(startTab));
	onMount(() => {
		if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
		const query = window.matchMedia('(max-width: 640px)');
		const sync = () => (tabsHorizontal = query.matches);
		sync();
		query.addEventListener('change', sync);
		return () => query.removeEventListener('change', sync);
	});

	async function handleTabKeydown(event: KeyboardEvent): Promise<void> {
		const next = nextTab(tabs.map((tab) => tab.id), activeTab, event.key);
		if (!next) return;
		event.preventDefault();
		selectTab(next);
		await tick();
		tabButtons[next]?.focus();
	}

	// ---------------------------------------------------------------- current message lifetime
	let currentRetention: string | null = null;
	let retentionReady = false;
	let retentionError: '' | RetentionProblem = '';
	let retentionRequestKey = '';
	let retentionAbort: AbortController | null = null;
	$: {
		const key = `${$activeServerUrl}|${channel.id}|${$currentUser?.dbUserId ?? 'guest'}|${String(channel.autoDeleteAfter)}`;
		if (key !== retentionRequestKey) {
			retentionRequestKey = key;
			void loadCurrentRetention($activeServerUrl, channel.id, key);
		}
	}
	$: effectiveAutoDelete = retentionReady
		? currentRetention === 'forever' ? null : currentRetention
		: undefined;

	async function loadCurrentRetention(server: string, id: string, key: string): Promise<void> {
		retentionAbort?.abort();
		const abort = new AbortController();
		retentionAbort = abort;
		retentionReady = false;
		retentionError = '';
		const token = getAuthToken(server);
		if (!token) {
			retentionError = 'signin';
			return;
		}
		try {
			const response = await fetch(`${server}/api/privacy/channels/${encodeURIComponent(id)}`, {
				headers: { Authorization: `Bearer ${token}` }, credentials: 'include', signal: abort.signal
			});
			if (!response.ok) {
				const refusal = await response.json().catch(() => null);
				if (abort.signal.aborted || retentionRequestKey !== key) return;
				if (retentionProblem(response.status, refusal?.error, isConversation) === 'unopened') {
					retentionError = 'unopened';
					return;
				}
				throw new Error(`lifetime check failed (${response.status})`);
			}
			const label = currentRetentionFromPrivacy(await response.json(), id);
			if (abort.signal.aborted || retentionRequestKey !== key || getAuthToken(server) !== token || $activeServerUrl !== server) return;
			if (label === null) {
				retentionError = 'invalid';
				return;
			}
			currentRetention = label;
			retentionReady = true;
		} catch (error) {
			if (abort.signal.aborted || retentionRequestKey !== key) return;
			console.warn('[channel-settings] lifetime check failed', error);
			retentionError = 'failed';
		}
	}
	onDestroy(() => retentionAbort?.abort());

	$: retentionErrorText =
		retentionError === 'signin'
			? $_('chset.signin_check')
			: retentionError === 'invalid'
				? $_('chset.unknown_lifetime')
				: retentionError === 'unopened'
					? $_('chset.unopened_text')
					: $_('chset.until_confirmed');

	/** Unsaved lifetime choice; undefined while the room keeps its current one. */
	let draftRetention: RetentionChoice | undefined = undefined;
	let retentionSelect = '';
	$: shownRetention = draftRetention !== undefined ? draftRetention : (effectiveAutoDelete as RetentionChoice | undefined);
	$: if (!retentionBusy) retentionSelect = retentionValue(shownRetention);
	let retentionBusy = false;

	async function chooseRetention(value: string): Promise<void> {
		if (!retentionReady) return;
		const next = retentionChoiceFor(value);
		const previous = shownRetention;
		if (next === previous) return;
		retentionBusy = true;
		let ok = true;
		if (isLiveRetention(next) && !isLiveRetention(previous)) {
			ok = await confirmAction({
				title: $_('chset.live_title', { values: { name: channel.name } }),
				body: $_('chset.live_body'),
				confirm: $_('chset.live_confirm')
			});
		} else if (next === null && previous !== null) {
			ok = await confirmAction({
				title: $_('chset.forever_title'),
				body: $_('chset.forever_body', { values: { name: channel.name } }),
				confirm: $_('channel_access.retention_forever')
			});
		}
		retentionBusy = false;
		if (!ok) {
			retentionSelect = retentionValue(previous);
			return;
		}
		draftRetention = next === effectiveAutoDelete ? undefined : next;
	}

	// ---------------------------------------------------------------- who can open (channel gate)
	let gateStatus: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
	let gateBase: RoomAccess | null = null;
	let tempGate = OPEN_TO_ALL;
	/** Older servers keep a rank with a room, but take no roles here. */
	let gateTakesRoles = false;
	let gateServer = '';
	$: gateApplies = hasChannelGate(channelKind) || isFolder;

	async function gateRequest(path: string, init: RequestInit, server: string): Promise<Record<string, unknown>> {
		const token = getAuthToken(server);
		if (!token) throw new Error('not signed in');
		const response = await fetch(`${server}/api/server-center${path}`, {
			...init,
			credentials: 'include',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) }
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(`channel gate request failed (${response.status})`);
		return data as Record<string, unknown>;
	}

	async function loadGate(): Promise<void> {
		const server = $activeServerUrl;
		gateServer = server;
		gateStatus = 'loading';
		try {
			const data = await gateRequest('/channel-gates', {}, server);
			if (gateServer !== server) return;
			gateTakesRoles = data.roleIds !== undefined;
			gateBase = roomAccess(data, channel.id);
			tempGate = gateBase;
			gateStatus = 'ready';
		} catch (error) {
			if (gateServer !== server) return;
			console.warn('[channel-settings] channel gate load failed', error);
			gateStatus = 'error';
		}
	}

	function ensureGateLoaded(): void {
		if (isStaff && gateApplies && (gateStatus === 'idle' || gateStatus === 'error')) void loadGate();
	}

	// ---------------------------------------------------------------- AI accounts (human space or AI space)
	let aiStatus: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
	let aiRoom: RoomAiSpace | null = null;
	let aiBase: RoomChoice | null = null;
	let tempAi: RoomChoice = '';
	let aiServer = '';
	let aiProblem = '';
	$: aiReady = aiRoom?.state === 'ready' ? aiRoom : null;
	$: aiEditable = aiReady !== null && canMarkRooms($currentUser?.highestRole, aiReady.adminsMayMark);
	$: aiWarning = aiReady && aiBase !== null && tempAi !== aiBase
		? markWarning($_, aiReady.effective, effectiveChoice(tempAi, aiReady.follows), aiReady.bots)
		: null;

	async function loadAiSpace(): Promise<void> {
		const server = $activeServerUrl;
		const id = channel.id;
		aiServer = server;
		aiStatus = 'loading';
		try {
			const token = getAuthToken(server);
			if (!token) throw new Error('not signed in');
			const answer = await loadRoomAiSpace({ server, token }, id);
			if (aiServer !== server || channel.id !== id) return;
			if (answer.state === 'unknown') throw new Error('unclear answer');
			aiRoom = answer;
			aiBase = answer.state === 'ready' ? answer.choice : null;
			tempAi = aiBase ?? '';
			aiStatus = 'ready';
		} catch (error) {
			if (aiServer !== server || channel.id !== id) return;
			console.warn('[channel-settings] AI space load failed', error);
			aiStatus = 'error';
		}
	}

	function ensureAiSpaceLoaded(): void {
		if (isStaff && gateApplies && !isFolder && (aiStatus === 'idle' || aiStatus === 'error')) void loadAiSpace();
	}

	// ---------------------------------------------------------------- AIs that post announcements
	/** 'none': an older server, which has no such list. */
	let posterStatus: 'idle' | 'loading' | 'ready' | 'none' | 'error' = 'idle';
	let posters: AnnouncementAi[] = [];
	let posterBase: number[] | null = null;
	let tempPosters: number[] = [];
	let posterServer = '';
	$: canPickPosters = isStaff && channelKind === 'announcement';

	async function loadPosters(): Promise<void> {
		const server = $activeServerUrl;
		const id = channel.id;
		posterServer = server;
		posterStatus = 'loading';
		try {
			const token = getAuthToken(server);
			if (!token) throw new Error('not signed in');
			const answer = await loadAnnouncementAis({ server, token }, id);
			if (posterServer !== server || channel.id !== id) return;
			posters = answer ?? [];
			posterBase = answer && pickedIds(answer);
			tempPosters = posterBase ?? [];
			posterStatus = answer ? 'ready' : 'none';
		} catch (error) {
			if (posterServer !== server || channel.id !== id) return;
			console.warn('[channel-settings] announcement AI load failed', error);
			posterStatus = 'error';
		}
	}

	function ensurePostersLoaded(): void {
		if (canPickPosters && (posterStatus === 'idle' || posterStatus === 'error')) void loadPosters();
	}

	const posterChoice = (ai: AnnouncementAi) => ({ id: String(ai.id), label: ai.name });

	// ---------------------------------------------------------------- Lore binding (spec 2026-08-28 P1.4)
	let loreBindingAvailable = false;
	let loreBindingActive = false;
	let loreBindingStatus = '';
	let loreBindingBusy = false;
	let tempLoreRepoChannel = '';
	let tempLorePath = '/';
	let tempLoreBranch = 'main';
	let tempLoreMode = 'hybrid';
	let tempLoreAllowedTypes = '';
	$: loreChannels = $channels.filter((c) => (c.type || 'text') === 'lore');
	$: loreRepoOptions = loreChannels.map((c) => ({ value: c.id, label: c.name }));
	const LORE_MODE_OPTIONS = [
		{ value: 'none', label: $_('chset.lore_none') },
		{ value: 'direct', label: $_('chset.lore_direct') },
		{ value: 'stage', label: $_('chset.lore_stage') },
		{ value: 'hybrid', label: $_('chset.lore_hybrid') }
	];
	void hasAddonCapability('lore').then((ok) => {
		loreBindingAvailable = ok;
	});

	async function loadLoreBinding(channelId: string): Promise<void> {
		loreBindingActive = false;
		loreBindingStatus = '';
		tempLoreRepoChannel = '';
		tempLorePath = '/';
		tempLoreBranch = 'main';
		tempLoreMode = 'hybrid';
		tempLoreAllowedTypes = '';
		const numeric = parseLoreChannelId(channelId);
		const token = getAuthToken();
		if (!numeric || !token || !loreBindingAvailable) return;
		try {
			const b = await getLoreBinding(token, numeric);
			if (b) {
				loreBindingActive = true;
				tempLoreRepoChannel = `ch_${b.repoChannelId.toString(16)}`;
				tempLorePath = b.path;
				tempLoreBranch = b.branch;
				tempLoreMode = b.mode;
				tempLoreAllowedTypes = b.allowedTypes.join(', ');
			}
		} catch {
			// Leave the form blank; saving will surface errors.
		}
	}

	async function saveLoreBinding(): Promise<void> {
		const numeric = parseLoreChannelId(channel.id);
		const repoNumeric = parseLoreChannelId(tempLoreRepoChannel);
		const token = getAuthToken();
		if (!numeric || !repoNumeric || !token) return;
		loreBindingBusy = true;
		loreBindingStatus = '';
		try {
			await setLoreBinding(token, numeric, {
				repoChannelId: repoNumeric,
				path: tempLorePath,
				branch: tempLoreBranch || 'main',
				mode: tempLoreMode,
				allowedTypes: tempLoreAllowedTypes
					.split(',')
					.map((s) => s.trim())
					.filter(Boolean)
			});
			loreBindingActive = true;
			loreBindingStatus = 'saved';
		} catch (e) {
			console.warn('[channel-settings] lore binding save failed', e);
			loreBindingStatus = 'save-failed';
		} finally {
			loreBindingBusy = false;
		}
	}

	/** Enter in a binding field saves the binding, never the whole dialog's form. */
	function handleLoreKeydown(event: KeyboardEvent): void {
		if (event.key !== 'Enter' || event.isComposing) return;
		event.preventDefault();
		if (!loreBindingBusy && tempLoreRepoChannel && tempLorePath.startsWith('/')) void saveLoreBinding();
	}

	async function removeLoreBinding(): Promise<void> {
		const numeric = parseLoreChannelId(channel.id);
		const token = getAuthToken();
		if (!numeric || !token) return;
		loreBindingBusy = true;
		loreBindingStatus = '';
		try {
			await deleteLoreBinding(token, numeric);
			loreBindingActive = false;
			tempLoreRepoChannel = '';
			tempLorePath = '/';
			loreBindingStatus = 'removed';
		} catch (e) {
			console.warn('[channel-settings] lore binding remove failed', e);
			loreBindingStatus = 'remove-failed';
		} finally {
			loreBindingBusy = false;
		}
	}

	// ---------------------------------------------------------------- draft fields
	let activeChannelId = '';
	let tempPersistMessages = false;
	let tempDescription = '';
	let tempChannelName = '';
	let tempWatchQueueEnabled = false;
	let tempForceSpoiler = false;
	let tempVoiceUserLimit = '';
	let tempVoiceForceSolo = false;
	let tempEntryMode = 'open';
	let tempSpeakers = 'admins';
	let tempLiveTtl = '';
	let tempLiveCap = '';
	let tempLiveGrace = '';
	let tempLiveAttachMax = '';
	let tempAfkAnnounce = true;
	let tempLiveRenderWindow = getLiveRenderWindow();
	let baseRenderWindow = tempLiveRenderWindow;

	$: if (channel && channel.id !== activeChannelId) {
		activeChannelId = channel.id;
		void loadLoreBinding(channel.id);
		tempPersistMessages = channel.persistMessages || false;
		tempDescription = channel.description || '';
		tempChannelName = channel.name || '';
		tempWatchQueueEnabled = channel.watchQueueEnabled || false;
		tempForceSpoiler = channel.forceSpoiler || false;
		tempVoiceUserLimit = channel.voiceSettings?.userLimit ? String(channel.voiceSettings.userLimit) : '';
		tempVoiceForceSolo = channel.voiceSettings?.forceSolo === true;
		tempEntryMode = effectiveEntryMode(channel.voiceSettings);
		tempSpeakers = effectiveListenOnlySpeakers(channel.voiceSettings);
		tempLiveTtl = '';
		tempLiveCap = '';
		tempLiveGrace = '';
		tempLiveAttachMax = '';
		tempAfkAnnounce = true;
		tempLiveRenderWindow = getLiveRenderWindow();
		baseRenderWindow = tempLiveRenderWindow;
		draftRetention = undefined;
		gateStatus = 'idle';
		gateBase = null;
		aiStatus = 'idle';
		aiRoom = null;
		aiBase = null;
		tempAi = '';
		aiProblem = '';
		posterStatus = 'idle';
		posters = [];
		posterBase = null;
		tempPosters = [];
		saveError = '';
		clearState = 'idle';
	}

	$: liveActive = isLiveRetention(
		draftRetention !== undefined ? draftRetention : retentionReady ? effectiveAutoDelete : channel.autoDeleteAfter
	);

	$: baseline = {
		name: channel.name || '',
		description: channel.description || '',
		forceSpoiler: channel.forceSpoiler || false,
		watchQueueEnabled: channel.watchQueueEnabled || false,
		persistMessages: channel.persistMessages || false,
		voiceUserLimit: channel.voiceSettings?.userLimit ? String(channel.voiceSettings.userLimit) : '',
		voiceForceSolo: channel.voiceSettings?.forceSolo === true,
		voiceEntryMode: effectiveEntryMode(channel.voiceSettings),
		voiceListenOnlySpeakers: effectiveListenOnlySpeakers(channel.voiceSettings),
		renderWindow: baseRenderWindow,
		gate: gateBase,
		aiSpace: aiBase,
		announcementAis: posterBase,
		// Nothing stores this yet (see the handoff), so the client default is the baseline.
		afkAnnounce: true
	} satisfies ChannelDraftBaseline;
	$: dirty = channelDraftDirty(
		{
			name: tempChannelName,
			description: tempDescription,
			forceSpoiler: tempForceSpoiler,
			watchQueueEnabled: tempWatchQueueEnabled,
			persistMessages: tempPersistMessages,
			voiceUserLimit: tempVoiceUserLimit,
			voiceForceSolo: tempVoiceForceSolo,
			voiceEntryMode: tempEntryMode,
			voiceListenOnlySpeakers: tempSpeakers,
			renderWindow: tempLiveRenderWindow,
			gate: gateStatus === 'ready' ? tempGate : null,
			aiSpace: aiEditable ? tempAi : null,
			announcementAis: posterStatus === 'ready' ? tempPosters : null,
			afkAnnounce: liveActive ? tempAfkAnnounce : true,
			retention: draftRetention,
			liveFields: liveActive ? [tempLiveTtl, tempLiveCap, tempLiveGrace, tempLiveAttachMax] : []
		},
		baseline
	);

	function parseVoiceUserLimitInput(rawValue: string): number | null {
		const trimmed = rawValue.trim();
		if (!trimmed) return null;
		const parsed = Number.parseInt(trimmed, 10);
		if (!Number.isFinite(parsed) || parsed < 1) return 1;
		return Math.min(99, parsed);
	}

	function parseDurationToMs(input: string): number | null {
		const trimmed = input.trim().toLowerCase();
		if (!trimmed) return null;
		const match = trimmed.match(/^(\d+)\s*(ms|s|m|h|d)?$/);
		if (!match) return null;
		const val = parseInt(match[1], 10);
		const unit = match[2] || 'ms';
		switch (unit) {
			case 'ms': return val;
			case 's': return val * 1000;
			case 'm': return val * 60 * 1000;
			case 'h': return val * 60 * 60 * 1000;
			case 'd': return val * 24 * 60 * 60 * 1000;
			default: return val;
		}
	}

	function parseNumberInput(input: string): number | null {
		const trimmed = input.trim();
		if (!trimmed) return null;
		const val = parseInt(trimmed, 10);
		return Number.isFinite(val) ? val : null;
	}

	function getLiveRenderWindow(): number {
		try {
			const v = localStorage.getItem('wabi:liveRenderWindow');
			if (v !== null) {
				const n = parseInt(v, 10);
				if (Number.isFinite(n) && n > 0) return n;
			}
		} catch {}
		return 250;
	}

	function setLiveRenderWindow(val: number): void {
		try {
			localStorage.setItem('wabi:liveRenderWindow', String(val));
		} catch {}
	}

	function buildDraftVoiceSettings(): VoiceChannelSettings | undefined {
		if (channel.type !== 'voice') {
			return channel.voiceSettings;
		}

		const next: VoiceChannelSettings = {};
		const userLimit = parseVoiceUserLimitInput(tempVoiceUserLimit);
		if (userLimit !== null) {
			next.userLimit = userLimit;
		}
		if (tempVoiceForceSolo) {
			next.forceSolo = true;
		}
		if (channel.voiceSettings?.bitrateMode) {
			next.bitrateMode = channel.voiceSettings.bitrateMode;
		}
		// Sent only when changed: the server keeps what a save leaves out, and an older listen-only
		// room keeps its stricter rule until somebody really chooses another.
		if (tempEntryMode !== effectiveEntryMode(channel.voiceSettings)) {
			next.entryMode = tempEntryMode as VoiceChannelSettings['entryMode'];
		}
		if (tempSpeakers !== effectiveListenOnlySpeakers(channel.voiceSettings)) {
			next.listenOnlySpeakers = tempSpeakers as VoiceChannelSettings['listenOnlySpeakers'];
		}
		return Object.keys(next).length > 0 ? next : undefined;
	}

	function saveChannelSettings(autoDeleteAfter?: RetentionChoice): void {
		const liveUpdates: Record<string, unknown> = {};
		if (isLiveRetention(tempLiveTtl ? undefined : effectiveAutoDelete) || isLiveRetention(autoDeleteAfter)) {
			const ttlMs = parseDurationToMs(tempLiveTtl);
			if (ttlMs !== null) liveUpdates.liveTtlMs = ttlMs;
			const cap = parseNumberInput(tempLiveCap);
			if (cap !== null) liveUpdates.liveCap = cap;
			const grace = parseDurationToMs(tempLiveGrace);
			if (grace !== null) liveUpdates.liveGraceMs = grace;
			if (tempLiveAttachMax.trim()) liveUpdates.liveAttachMax = tempLiveAttachMax.trim();
			liveUpdates.afkAnnounce = tempAfkAnnounce;
		}
		dispatch('save', {
			channelId: channel.id,
			updates: {
				...explicitRetentionUpdate(autoDeleteAfter),
				persistMessages: canTogglePersistMessages ? tempPersistMessages : channel.persistMessages,
				description: tempDescription,
				name: tempChannelName.trim() || channel.name,
				watchQueueEnabled: canManageWatchQueue ? tempWatchQueueEnabled : channel.watchQueueEnabled,
				forceSpoiler: tempForceSpoiler,
				voiceSettings: canManageVoiceSettings ? buildDraftVoiceSettings() : channel.voiceSettings,
				...liveUpdates
			} as any
		});
		setLiveRenderWindow(tempLiveRenderWindow);
	}

	/** One paragraph: line breaks typed or pasted become spaces, Enter saves like the other fields. */
	function handleDescriptionInput(event: Event & { currentTarget: HTMLTextAreaElement }): void {
		const field = event.currentTarget;
		const flat = field.value.replace(/\r?\n/g, ' ');
		if (flat !== field.value) {
			const caret = field.selectionStart;
			field.value = flat;
			field.setSelectionRange(caret, caret);
		}
		tempDescription = flat;
	}

	// WebKit (the Tauri shell on macOS and iOS) and Firefox have no `field-sizing: content`, so
	// there the description would stay one line and scroll inside itself. Grow it by hand to its
	// content height; the CSS max-height still caps it at five lines.
	const descriptionGrowsNatively =
		typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');

	function fitDescription(field: HTMLTextAreaElement): void {
		if (descriptionGrowsNatively) return;
		field.style.height = 'auto';
		field.style.height = `${field.scrollHeight + (field.offsetHeight - field.clientHeight)}px`;
	}

	function descriptionFit(field: HTMLTextAreaElement, _value: string) {
		fitDescription(field);
		return { update: () => fitDescription(field) };
	}

	function handleDescriptionKeydown(event: KeyboardEvent & { currentTarget: HTMLTextAreaElement }): void {
		if (event.key !== 'Enter' || event.isComposing) return;
		event.preventDefault();
		event.currentTarget.form?.requestSubmit();
	}

	// ---------------------------------------------------------------- save
	let saving = false;
	let saveError = '';

	async function handleSave(): Promise<void> {
		if (saving || !dirty) return;
		saveError = '';
		if (aiEditable && aiBase !== null && tempAi !== aiBase) {
			// Someone may have changed the room since this opened. Warn about what is true now.
			saving = true;
			const wanted = tempAi;
			await loadAiSpace();
			tempAi = wanted;
			saving = false;
			await tick();
			if (aiStatus !== 'ready' || !aiEditable) {
				activeTab = 'permissions';
				return;
			}
		}
		// Asked before anything is sent, so Cancel leaves the role gate alone too.
		const opening = aiReady !== null && effectiveChoice(tempAi, aiReady.follows) === 'ai';
		const steps = await planSave(
			{
				gate: gateStatus === 'ready' && gateBase !== null && !sameAccess(tempGate, gateBase),
				mark: aiEditable && aiBase !== null && tempAi !== aiBase,
				warning: aiWarning
			},
			(warning) => confirmAction({
				title: $_('ai_space.confirm_title'),
				body: warning,
				confirm: $_(opening ? 'ai_space.confirm_open' : 'ai_space.confirm_close')
			})
		);
		if (!steps) return;
		if (steps.includes('gate')) {
			saving = true;
			try {
				await gateRequest(
					`/channel-gates/${encodeURIComponent(channel.id)}`,
					{ method: 'PUT', body: JSON.stringify({ minRole: tempGate.minRole || null, ...(gateTakesRoles ? { roleIds: tempGate.roleIds } : {}) }) },
					gateServer || $activeServerUrl
				);
				gateBase = tempGate;
			} catch (error) {
				console.warn('[channel-settings] channel gate save failed', error);
				saveError = 'gate';
				saving = false;
				activeTab = 'permissions';
				return;
			}
			saving = false;
		}
		// Before the room can become a human space, where no AI is left to change.
		if (posterStatus === 'ready' && posterBase && !samePicked(tempPosters, posterBase)) {
			saving = true;
			try {
				const token = getAuthToken(posterServer);
				if (!token) throw new Error('not signed in');
				posters = await saveAnnouncementAis({ server: posterServer, token }, channel.id, posterBase, tempPosters);
				posterBase = pickedIds(posters);
				tempPosters = posterBase;
			} catch (error) {
				console.warn('[channel-settings] announcement AI save failed', error);
				saveError = 'posters';
				saving = false;
				activeTab = 'permissions';
				return;
			}
			saving = false;
		}
		if (steps.includes('ai_space')) {
			saving = true;
			try {
				const token = getAuthToken(aiServer);
				if (!token) throw new Error('');
				await saveRoomAiSpace({ server: aiServer, token }, channel.id, tempAi);
				aiBase = tempAi;
			} catch (error) {
				console.warn('[channel-settings] AI space save failed', error);
				aiProblem = saveProblem($_, error);
				saveError = 'ai_space';
				saving = false;
				activeTab = 'permissions';
				return;
			}
			saving = false;
		}
		saveChannelSettings(draftRetention);
	}

	// ---------------------------------------------------------------- history
	let clearState: 'idle' | 'busy' | 'done' | 'error' = 'idle';
	let clearProblem = '';

	async function clearAllMessages(): Promise<void> {
		if (!canClearMessages || isConversation || clearState === 'busy') return;
		const confirmed = await confirmAction({
			title: $_('chset.clear_title', { values: { name: channel.name } }),
			body: $_('chset.clear_body'),
			confirm: $_('chset.clear_confirm'),
			danger: true
		});
		if (!confirmed) return;
		if (!get(connected)) {
			clearState = 'error';
			clearProblem = $_('chset.clear_reconnect');
			return;
		}
		const sock = getSocket();
		if (!sock) {
			clearState = 'error';
			clearProblem = $_('chset.clear_unavailable');
			return;
		}
		clearState = 'busy';
		const requestedChannelId = channel.id;
		const onSuccess = (payload: { channelId?: string }) => {
			if (payload?.channelId !== requestedChannelId) return;
			cleanup();
			clearState = 'done';
		};
		const onError = (payload: { channelId?: string; error?: string }) => {
			if (payload?.channelId !== requestedChannelId) return;
			cleanup();
			console.warn('[channel-settings] clear failed', payload?.error);
			clearState = 'error';
			clearProblem = payload?.error || $_('chset.clear_nothing');
		};
		const cleanup = () => {
			clearTimeout(timer);
			sock.off('channel-messages-cleared', onSuccess);
			sock.off('clear-channel-error', onError);
		};
		const timer = setTimeout(() => {
			cleanup();
			clearState = 'error';
			clearProblem = $_('chset.clear_timeout');
		}, 15_000);
		sock.on('channel-messages-cleared', onSuccess);
		sock.on('clear-channel-error', onError);
		sock.emit('clear-channel-messages', { channelId: requestedChannelId });
	}

	let localClearState: 'idle' | 'done' | 'error' = 'idle';

	/** Clear this channel's in-memory view; unowned legacy archives are untouched. */
	async function clearLocalMessagesOnly(): Promise<void> {
		if (isConversation) return;
		const confirmed = await confirmAction({
			title: $_('chset.local_clear_title'),
			body: $_('chset.local_clear_body', { values: { name: channel.name } }),
			confirm: $_('chset.local_clear_confirm')
		});
		if (!confirmed) return;
		try {
			const { channelMessages } = await import('$lib/socket');
			channelMessages.update((state) => inRuns(state, runsOf(channel.id), () => []));
			localClearState = 'done';
		} catch (err) {
			console.warn('[channel-settings] local clear failed', err);
			localClearState = 'error';
		}
	}

	// ---------------------------------------------------------------- footer rule only when the body scrolls
	let bodyScrolls = false;
	function watchBodyScroll(node: HTMLElement) {
		const body = node.closest<HTMLElement>('.base-modal__body');
		if (!body || typeof ResizeObserver === 'undefined') return {};
		const measure = () => (bodyScrolls = body.scrollHeight > body.clientHeight + 1);
		const observer = new ResizeObserver(measure);
		observer.observe(body);
		observer.observe(node);
		measure();
		return { destroy: () => observer.disconnect() };
	}

	const close = () => dispatch('close');
</script>

<BaseModal
	isOpen={true}
	onClose={close}
	size="lg"
	padded
	title={settingsTitle}
	note={placeName}
	panelClass="channel-settings"
>
	<form id={formId} class="cs-layout" use:watchBodyScroll on:submit|preventDefault={() => void handleSave()}>
		<div class="w-seg w-seg--vertical cs-tabs" role="tablist" aria-orientation={tabsHorizontal ? 'horizontal' : 'vertical'} aria-label={$_('chset.sections_label', { values: { title: settingsTitle } })}>
			{#each tabs as tab (tab.id)}
				<button
					type="button"
					role="tab"
					id="{uid}-tab-{tab.id}"
					aria-selected={activeTab === tab.id}
					aria-controls="{uid}-panel"
					tabindex={activeTab === tab.id ? 0 : -1}
					bind:this={tabButtons[tab.id]}
					on:click={() => selectTab(tab.id)}
					on:keydown={handleTabKeydown}
				>
					<Icon name={tab.id === 'permissions' ? 'shield' : tab.id === 'retention' ? 'clock' : 'sliders'} size={16} />
					{tab.label}
				</button>
			{/each}
		</div>

		<div class="cs-panel" role="tabpanel" id="{uid}-panel" aria-labelledby="{uid}-tab-{activeTab}">
			{#if activeTab === 'general'}
				<div class="cs-fields">
					<div class="cs-field">
						<label class="w-label" for="{uid}-name">{$_('messages.viewer.details_name')}</label>
						<div class="w-field cs-name">
							{#if isChatLikeChannel}<span class="cs-prefix" aria-hidden="true">#</span>{/if}
							<input id="{uid}-name" type="text" bind:value={tempChannelName} maxlength="64" autocomplete="off" disabled={!isStaff} />
						</div>
					</div>
					{#if !isFolder}
						<div class="cs-field">
							<label class="w-label" for="{uid}-description">{$_('donation_config.description')}</label>
							<!-- Grows with the text instead of clipping it; it stays one paragraph. -->
							<textarea
								id="{uid}-description"
								class="w-field cs-description"
								rows="1"
								value={tempDescription}
								on:input={handleDescriptionInput}
								on:keydown={handleDescriptionKeydown}
								use:descriptionFit={tempDescription}
								placeholder={$_('chset.description_placeholder', { values: { noun: kindNoun } })}
								maxlength="200"
								aria-describedby="{uid}-description-count"
								disabled={!isStaff}
							></textarea>
							<div class="w-field-foot">
								<span class="w-field-count" id="{uid}-description-count">{tempDescription.length} / 200</span>
							</div>
						</div>
					{/if}
				</div>

				<div class="w-srows cs-rows">
					{#if isWikiChannel || isForumChannel || isGalleryChannel}
						<div class="w-srow">
							<div class="w-srow__text">
								<p class="w-srow__label">{isWikiChannel ? $_('wiki.pages') : isForumChannel ? $_('places.threads') : $_('main_layout.tab_albums_short')}</p>
								<p class="w-srow__hint">
									{#if isWikiChannel}{$_('chset.wiki_hint')}
									{:else if isForumChannel}{$_('chset.forum_hint')}
									{:else}{$_('chset.gallery_hint')}{/if}
								</p>
							</div>
						</div>
					{/if}

					{#if isVoiceChannel}
						<div class="w-srow">
							<div class="w-srow__text">
								<label class="w-srow__label" for="{uid}-capacity">{$_('chset.capacity')}</label>
								<p class="w-srow__hint" id="{uid}-capacity-hint">
									{$_('chset.capacity_hint')}{#if !canManageVoiceSettings} {$_('chset_model.managers_only_hint')}{/if}
								</p>
							</div>
							<div class="w-srow__control">
								<input
									id="{uid}-capacity"
									class="w-field cs-number"
									type="number"
									min="1"
									max="99"
									step="1"
									inputmode="numeric"
									value={tempVoiceUserLimit}
									on:input={(event) => (tempVoiceUserLimit = event.currentTarget.value)}
									placeholder={$_('chset.no_limit')}
									aria-describedby="{uid}-capacity-hint"
									disabled={!canManageVoiceSettings}
								/>
							</div>
						</div>
						<div class="w-srow">
							<div class="w-srow__text">
								<p class="w-srow__label" id="{uid}-solo-label">{$_('chset.focused_audio')}</p>
								<p class="w-srow__hint" id="{uid}-solo-hint">
									{$_('chset.focused_hint')}{#if !canManageVoiceSettings} {$_('chset_model.managers_only_hint')}{/if}
								</p>
							</div>
							<div class="w-srow__control">
								<Switch labelledby="{uid}-solo-label" describedby="{uid}-solo-hint" bind:checked={tempVoiceForceSolo} disabled={!canManageVoiceSettings} />
							</div>
						</div>
						<div class="w-srow">
							<div class="w-srow__text">
								<p class="w-srow__label">{$_('chset.entry_mode_label')}</p>
								<p class="w-srow__hint">
									{$_('chset.entry_mode_hint')}{#if !canManageVoiceSettings}{' '}{$_('chset_model.managers_only_hint')}{/if}
								</p>
							</div>
							<div class="w-srow__control">
								<Select ariaLabel={$_('chset.entry_mode_label')} options={entryModeChoices($_, canSetOwnerOnlySpeakers, channel.voiceSettings)} bind:value={tempEntryMode} align="end" disabled={!canManageVoiceSettings} />
							</div>
						</div>
						<div class="w-srow">
							<div class="w-srow__text">
								<p class="w-srow__label">{$_('chset.listen_only_speakers_label')}</p>
								<p class="w-srow__hint">
									{$_('chset.listen_only_speakers_hint')}{#if !canManageVoiceSettings}{' '}{$_('chset_model.managers_only_hint')}{:else if !canSetOwnerOnlySpeakers}{' '}{$_('chset.listen_only_owner_hint')}{/if}
								</p>
							</div>
							<div class="w-srow__control">
								<Select ariaLabel={$_('chset.listen_only_speakers_label')} options={listenOnlySpeakerChoices($_, canSetOwnerOnlySpeakers, effectiveListenOnlySpeakers(channel.voiceSettings))} bind:value={tempSpeakers} align="end" disabled={!canManageVoiceSettings} />
							</div>
						</div>
					{/if}

					{#if isChatLikeChannel && !isConversation}
						<div class="w-srow">
							<div class="w-srow__text">
								<!-- On: the words are a spoiler themselves, and a click on them turns it off again. -->
								<label class="cs-spoiler" class:spoiler-switch={isStaff} class:spoiler-switch--on={isStaff && tempForceSpoiler} for="{uid}-spoiler">
									<span class="w-srow__label" id="{uid}-spoiler-label">{$_('chset.spoiler_label')}</span>
									<span class="w-srow__hint" id="{uid}-spoiler-hint">{$_('chset.spoiler_hint')}</span>
								</label>
							</div>
							<div class="w-srow__control">
								<Switch id="{uid}-spoiler" labelledby="{uid}-spoiler-label" describedby="{uid}-spoiler-hint" bind:checked={tempForceSpoiler} disabled={!isStaff} />
							</div>
						</div>
					{/if}

					{#if !isConversation && !isVoiceChannel && !isFolder}
						<div class="w-srow">
							<div class="w-srow__text">
								<p class="w-srow__label" id="{uid}-queue-label">{$_('chset.queue_label')}</p>
								<p class="w-srow__hint" id="{uid}-queue-hint">
									{$_('chset.queue_hint', { values: { noun: kindNoun } })}{#if !canManageWatchQueue} {$_('chset_model.managers_only_hint')}{/if}
								</p>
							</div>
							<div class="w-srow__control">
								<Switch labelledby="{uid}-queue-label" describedby="{uid}-queue-hint" bind:checked={tempWatchQueueEnabled} disabled={!canManageWatchQueue} />
							</div>
						</div>
					{/if}

					<!-- Kinds without a Retention section keep the offline-copies switch here. -->
					{#if persistTab === 'general'}
						<div class="w-srow">
							<div class="w-srow__text">
								<p class="w-srow__label" id="{uid}-persist-label">{$_('chset.offline_label')}</p>
								<p class="w-srow__hint" id="{uid}-persist-hint">{$_('chset.offline_hint', { values: { noun: kindNoun } })}</p>
							</div>
							<div class="w-srow__control">
								<Switch labelledby="{uid}-persist-label" describedby="{uid}-persist-hint" bind:checked={tempPersistMessages} />
							</div>
						</div>
					{/if}
				</div>

				{#if isChatLikeChannel && loreBindingAvailable}
					<section class="cs-section" aria-labelledby="{uid}-lore-title">
						<h3 class="cs-section__title" id="{uid}-lore-title">{$_('chset.lore_title')}</h3>
						<p class="cs-section__hint">{$_('chset.lore_desc')}</p>
						{#if loreChannels.length === 0}
							<p class="cs-section__hint">{$_('chset.lore_no_channels')}</p>
						{:else}
							<div class="cs-lore">
								<div class="cs-field">
									<span class="w-label" id="{uid}-lore-repo">{$_('lore_project.repository_heading')}</span>
									<Select ariaLabel={$_('lore_project.repository_heading')} options={loreRepoOptions} bind:value={tempLoreRepoChannel} placeholder={$_('chset.choose_lore')} />
								</div>
								<div class="cs-field">
									<span class="w-label">{$_('server_policy.mode')}</span>
									<Select ariaLabel={$_('server_policy.mode')} options={LORE_MODE_OPTIONS} bind:value={tempLoreMode} />
								</div>
								<div class="cs-field">
									<label class="w-label" for="{uid}-lore-path">{$_('chset.target_path')}</label>
									<input id="{uid}-lore-path" class="w-field" type="text" on:keydown={handleLoreKeydown} bind:value={tempLorePath} placeholder="/art/concepts/" />
								</div>
								<div class="cs-field">
									<label class="w-label" for="{uid}-lore-branch">{$_('chset.branch')}</label>
									<input id="{uid}-lore-branch" class="w-field" type="text" on:keydown={handleLoreKeydown} bind:value={tempLoreBranch} placeholder="main" />
								</div>
								<div class="cs-field cs-field--wide">
									<label class="w-label" for="{uid}-lore-types">{$_('chset.allowed_types')}</label>
									<input id="{uid}-lore-types" class="w-field" type="text" on:keydown={handleLoreKeydown} bind:value={tempLoreAllowedTypes} placeholder="image/*, .blend" />
								</div>
							</div>
							<div class="cs-actions">
								<button class="w-btn w-btn--sm" type="button" disabled={loreBindingBusy || !tempLoreRepoChannel || !tempLorePath.startsWith('/')} on:click={saveLoreBinding}>
									{loreBindingActive ? $_('chset.update_binding') : $_('chset.save_binding')}
								</button>
								{#if loreBindingActive}
									<button class="w-btn w-btn--sm w-btn--danger" type="button" disabled={loreBindingBusy} on:click={removeLoreBinding}>{$_('chset.remove_binding')}</button>
								{/if}
								{#if loreBindingStatus === 'saved' || loreBindingStatus === 'removed'}
									<span class="cs-status" role="status">{loreBindingStatus === 'saved' ? $_('chset.binding_saved') : $_('chset.binding_removed')}</span>
								{/if}
							</div>
							{#if loreBindingStatus === 'save-failed' || loreBindingStatus === 'remove-failed'}
								<Notice
									class="cs-notice"
									title={loreBindingStatus === 'save-failed' ? $_('chset.save_binding_failed') : $_('chset.remove_binding_failed')}
									text={$_('chset.binding_unchanged')}
								/>
							{/if}
						{/if}
					</section>
				{/if}

				{#if (isChatLikeChannel && !isConversation && canClearMessages) || canDeleteChannel}
					<details class="cs-section cs-danger">
						<summary class="cs-section__title">{$_('lore_project.danger_zone')}</summary>
						<div class="w-srows">
							{#if isChatLikeChannel && !isConversation && canClearMessages}
								<div class="w-srow">
									<div class="w-srow__text">
										<p class="w-srow__label">{$_('chset.clear_history_label')}</p>
										<p class="w-srow__hint">{$_('chset.clear_history_hint')}</p>
									</div>
									<div class="w-srow__control">
										<button class="w-btn w-btn--danger" type="button" aria-busy={clearState === 'busy'} disabled={clearState === 'busy'} on:click={clearAllMessages}>
											{clearState === 'busy' ? $_('chset.clearing') : $_('chset.clear_for_everyone')}
										</button>
									</div>
								</div>
							{/if}
							{#if canDeleteChannel}
								<div class="w-srow">
									<div class="w-srow__text">
										<p class="w-srow__label">{$_('chset.delete_noun_label', { values: { noun: kindNoun } })}</p>
										<p class="w-srow__hint">
											{isFolder ? $_('chset.delete_folder_hint') : $_('chset.delete_hint', { values: { name: placeName } })}
										</p>
									</div>
									<div class="w-srow__control">
										<button class="w-btn w-btn--danger" type="button" on:click={() => dispatch('delete', { channel })}>{$_('chset.delete_noun', { values: { noun: kindNoun } })}</button>
									</div>
								</div>
							{/if}
						</div>
						{#if clearState === 'done'}
							<p class="cs-status" role="status">{$_('chset.history_cleared')}</p>
						{:else if clearState === 'error'}
							<Notice class="cs-notice" title={$_('chset.clear_failed_title')} text={clearProblem} ondismiss={() => (clearState = 'idle')} />
						{/if}
					</details>
				{/if}
			{:else if activeTab === 'permissions'}
				<div class="w-srows">
					{#if gateApplies}
						<div class="w-srow w-srow--seal">
							<div class="w-srow__text">
								<p class="w-srow__label" id="{uid}-gate-label"><Icon name="eye" size={14} />{$_('channel_access.col_who')} {placeName}</p>
								<p class="w-srow__hint">
									{isStaff
										? $_(isFolder ? 'community_roles.folder' : 'chset.gate_staff_hint')
										: $_('chset.gate_member_hint')}
								</p>
							</div>
							{#if isStaff}
								<div class="w-srow__control">
									{#if gateStatus === 'loading' || gateStatus === 'idle'}
										<span class="w-skel cs-skel" aria-hidden="true"></span>
										<span class="w-sr-only" role="status">{$_('chset.checking_gate')}</span>
									{/if}
								</div>
							{/if}
						</div>
						{#if isStaff && gateStatus === 'ready'}
							<div class="cs-roles">
								<RoleAccessPicker access={tempGate} withRoles={gateTakesRoles} label="{$_('channel_access.col_who')} {placeName}" onchange={(next) => (tempGate = next)} />
							</div>
						{/if}
						{#if isStaff && gateStatus === 'error'}
							<Notice class="cs-notice" title={$_('chset.gate_check_title')} text={$_('chset.gate_check_text')} onretry={() => void loadGate()} retryLabel={$_('volunteer_boost.check_again')} />
						{/if}
						{#if saveError === 'gate'}
							<Notice class="cs-notice" title={$_('chset.gate_save_title')} text={$_('chset.gate_save_text')} />
						{/if}
						{#if isStaff && !isFolder}
							<div class="w-srow w-srow--seal">
								<div class="w-srow__text">
									<p class="w-srow__label"><Icon name="users" size={14} />{$_('ai_space.label')}</p>
									<p class="w-srow__hint">
										{#if aiRoom?.state === 'unreadable'}{$_('ai_space.unreadable')}{:else}{$_('ai_space.hint')}{/if}
										{#if aiReady && !aiEditable} {$_('ai_space.hint_admin_off')}{/if}
									</p>
									{#if aiWarning}<p class="w-srow__hint cs-ai-warning" role="status">{aiWarning}</p>{/if}
								</div>
								<div class="w-srow__control">
									{#if aiReady && aiEditable}
										<Select ariaLabel={$_('ai_space.label')} options={roomChoiceOptions($_, aiReady)} bind:value={tempAi} align="end" />
									{:else if aiReady}
										<span class="cs-fact">{$_(aiReady.effective === 'human' ? 'ai_space.human' : 'ai_space.ai')}</span>
									{:else if aiStatus === 'loading' || aiStatus === 'idle'}
										<span class="w-skel cs-skel" aria-hidden="true"></span>
									{/if}
								</div>
							</div>
							{#if aiStatus === 'error'}
								<Notice class="cs-notice" title={$_('ai_space.load_failed')} onretry={() => void loadAiSpace()} retryLabel={$_('ai_space.retry')} />
							{/if}
							{#if saveError === 'ai_space'}
								<Notice class="cs-notice" title={$_('ai_space.label')} text={aiProblem} />
							{/if}
						{/if}
						{#if canPickPosters && posterStatus !== 'none'}
							<div class="w-srow w-srow--seal">
								<div class="w-srow__text">
									<p class="w-srow__label"><Icon name="megaphone" size={14} />{$_('announce_ai.label')}</p>
									<p class="w-srow__hint">{$_(posterStatus === 'ready' && !posters.length ? 'announce_ai.no_ais' : 'announce_ai.hint')}</p>
								</div>
								<div class="w-srow__control">
									{#if posterStatus === 'loading' || posterStatus === 'idle'}<span class="w-skel cs-skel" aria-hidden="true"></span>{/if}
								</div>
							</div>
							{#if posterStatus === 'ready' && posters.length}
								<div class="cs-roles">
									<PickList
										label={$_('announce_ai.label')}
										picked={posters.filter((ai) => tempPosters.includes(ai.id)).map(posterChoice)}
										find={(query) => posters.filter((ai) => !tempPosters.includes(ai.id) && ai.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(posterChoice)}
										placeholder={$_('announce_ai.find')}
										emptyText={$_('announce_ai.nobody')}
										noneText={(query) => $_(query ? 'announce_ai.none' : 'announce_ai.all_picked', { values: { query } })}
										onpick={(id) => (tempPosters = [...tempPosters, Number(id)])}
										ondrop={(id) => (tempPosters = tempPosters.filter((held) => held !== Number(id)))}
									/>
								</div>
							{/if}
							{#if posterStatus === 'error'}
								<Notice class="cs-notice" title={$_('announce_ai.load_failed')} onretry={() => void loadPosters()} retryLabel={$_('ai_space.retry')} />
							{/if}
							{#if saveError === 'posters'}
								<Notice class="cs-notice" title={$_('announce_ai.save_failed')} text={$_('announce_ai.save_failed_text')} />
							{/if}
						{/if}
					{/if}
					<div class="w-srow w-srow--seal">
						<div class="w-srow__text">
							<p class="w-srow__label"><Icon name="key" size={14} />{$_('chset.who_change_title')}</p>
							<p class="w-srow__hint">
								{$_(canDeleteChannel ? 'chset.who_change_text' : 'chset.who_change_text_kept', { values: { noun: kindNoun, extra: isChatLikeChannel ? $_('chset.who_change_extra') : '' } })}
								{isStaff ? $_('chset.you_are_one') : $_('chset.ask_one')}
							</p>
						</div>
						<div class="w-srow__control"><span class="cs-fact">{$_('chset_model.managers_label')}</span></div>
					</div>
				</div>
			{:else if activeTab === 'retention'}
				<div class="w-srows">
					<div class="w-srow">
						<div class="w-srow__text">
							<p class="w-srow__label" id="{uid}-lifetime-label">{$_('chset.lifetime_label')}</p>
							<p class="w-srow__hint" id="{uid}-lifetime-hint">
								{$_('chset.lifetime_hint')}{#if !isStaff} {$_('chset_model.managers_only_hint')}{/if}
							</p>
						</div>
						<div class="w-srow__control">
							{#if retentionReady}
								<Select
									ariaLabel={$_('chset.lifetime_aria')}
									options={RETENTION_OPTIONS}
									bind:value={retentionSelect}
									onchange={(value) => void chooseRetention(value)}
									disabled={!isStaff || retentionBusy}
									align="end"
								/>
							{:else if !retentionError}
								<span class="w-skel cs-skel" aria-hidden="true"></span>
								<span class="w-sr-only" role="status">{$_('chset.checking_lifetime')}</span>
							{/if}
						</div>
					</div>
					{#if retentionError}
						<Notice
							class="cs-notice"
							title={retentionError === 'unopened' ? $_('chset.unopened_title') : $_('chset.lifetime_check_title')}
							text={retentionErrorText}
							onretry={retentionError === 'unopened' ? undefined : () => void loadCurrentRetention($activeServerUrl, channel.id, retentionRequestKey)}
							retryLabel={$_('chset.retry_lifetime')}
						/>
					{/if}

					{#if persistTab === 'retention'}
						<div class="w-srow">
							<div class="w-srow__text">
								<p class="w-srow__label" id="{uid}-persist-label">{$_('chset.offline_label')}</p>
								<p class="w-srow__hint" id="{uid}-persist-hint">{$_('chset.offline_hint', { values: { noun: kindNoun } })}</p>
							</div>
							<div class="w-srow__control">
								<Switch labelledby="{uid}-persist-label" describedby="{uid}-persist-hint" bind:checked={tempPersistMessages} />
							</div>
						</div>
					{/if}

					{#if !isConversation}
						<div class="w-srow">
							<div class="w-srow__text">
								<p class="w-srow__label">{$_('chset.local_messages_label')}</p>
								<p class="w-srow__hint">{$_('chset.local_messages_hint')}</p>
							</div>
							<div class="w-srow__control">
								<button class="w-btn" type="button" on:click={clearLocalMessagesOnly}>{$_('chset.local_clear_confirm')}</button>
							</div>
						</div>
						{#if localClearState === 'done'}
							<p class="cs-status" role="status">{$_('chset.local_cleared')}</p>
						{:else if localClearState === 'error'}
							<Notice class="cs-notice" title={$_('chset.local_clear_failed')} text={$_('notif.nothing_changed')} ondismiss={() => (localClearState = 'idle')} />
						{/if}
					{/if}
				</div>

				{#if liveActive}
					<section class="cs-section" aria-labelledby="{uid}-live-title">
						<h3 class="cs-section__title" id="{uid}-live-title">{$_('chset.live_room')}</h3>
						<p class="cs-section__hint">{$_('chset.live_desc')}</p>
						<div class="cs-lore">
							<div class="cs-field">
								<label class="w-label" for="{uid}-live-ttl">{$_('chset.live_ttl_label')}</label>
								<input id="{uid}-live-ttl" class="w-field" type="text" bind:value={tempLiveTtl} placeholder="10m" aria-describedby="{uid}-live-ttl-hint" />
								<p class="w-field-hint cs-hint" id="{uid}-live-ttl-hint">{$_('chset.duration_examples')}</p>
							</div>
							<div class="cs-field">
								<label class="w-label" for="{uid}-live-cap">{$_('chset.live_cap_label')}</label>
								<input id="{uid}-live-cap" class="w-field" type="text" inputmode="numeric" bind:value={tempLiveCap} placeholder="1000" aria-describedby="{uid}-live-cap-hint" />
								<p class="w-field-hint cs-hint" id="{uid}-live-cap-hint">{$_('chset.live_cap_hint')}</p>
							</div>
							<div class="cs-field">
								<label class="w-label" for="{uid}-live-grace">{$_('chset.live_grace_label')}</label>
								<input id="{uid}-live-grace" class="w-field" type="text" bind:value={tempLiveGrace} placeholder="60s" aria-describedby="{uid}-live-grace-hint" />
								<p class="w-field-hint cs-hint" id="{uid}-live-grace-hint">{$_('chset.live_grace_hint')}</p>
							</div>
							<div class="cs-field">
								<label class="w-label" for="{uid}-live-attach">{$_('chset.live_attach_label')}</label>
								<input id="{uid}-live-attach" class="w-field" type="text" bind:value={tempLiveAttachMax} placeholder="8 MB" />
							</div>
							<div class="cs-field">
								<label class="w-label" for="{uid}-live-window">{$_('chset.live_window_label')}</label>
								<input id="{uid}-live-window" class="w-field" type="number" min="50" max="5000" step="50" bind:value={tempLiveRenderWindow} aria-describedby="{uid}-live-window-hint" />
								<p class="w-field-hint cs-hint" id="{uid}-live-window-hint">{$_('chset.live_window_hint')}</p>
							</div>
						</div>
						<div class="w-srows cs-rows">
							<div class="w-srow">
								<div class="w-srow__text">
									<p class="w-srow__label" id="{uid}-afk-label">{$_('chset.afk_label')}</p>
									<!-- The server does not store a per-room choice yet (handed off), so the switch
									     stays on and says so instead of offering a change that is never kept. -->
									<p class="w-srow__hint" id="{uid}-afk-hint">{$_('chset.afk_hint')}</p>
								</div>
								<div class="w-srow__control">
									<Switch labelledby="{uid}-afk-label" describedby="{uid}-afk-hint" bind:checked={tempAfkAnnounce} disabled />
								</div>
							</div>
						</div>
					</section>
				{/if}
			{/if}
		</div>
	</form>

	<div slot="footer" class="w-dialog__foot cs-foot" class:w-dialog__foot--rule={bodyScrolls}>
		{#if draftRetention !== undefined}
			<p class="w-dialog__foot-start cs-unsaved"><span class="w-dot w-dot--warn" aria-hidden="true"></span>{$_('chset.lifetime_pending')}</p>
		{/if}
		<button type="button" class="w-btn w-btn--quiet" on:click={close} disabled={saving}>{$_('common.cancel')}</button>
		<button type="submit" form={formId} class="w-btn w-btn--primary" aria-busy={saving} disabled={!dirty || saving || !isStaff}>
			{saving ? $_('payment_access_panel.saving') : $_('shared_notes.save_changes')}
		</button>
	</div>
</BaseModal>

<style>
	/* One row with the words above it. */
	.w-srow:has(+ .cs-roles) {
		border-bottom: 0;
		min-height: 0;
	}
	.cs-roles {
		padding-bottom: 14px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.cs-spoiler {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	/* Nav on the left, the panel scrolls beside it; the nav stays at the top while it does. */
	.cs-layout {
		display: grid;
		grid-template-columns: 148px minmax(0, 1fr);
		column-gap: 32px;
		align-items: start;
		padding-top: 4px;
	}
	/* Sticks at its resting place (the layout's 4px top padding), so the tablist does not
	   nudge up under the pointer once the body scrolls. */
	.cs-tabs {
		position: sticky;
		top: 4px;
		z-index: 1;
		align-self: start;
	}
	.cs-tabs > button {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 40px;
		width: 100%;
	}
	/* One fixed frame for every section: the dialog keeps its size and place when you switch tabs
	   (nothing moves under the pointer) and only the body scrolls, like the Settings frame. */
	:global(.w-dialog.channel-settings) {
		height: min(720px, calc(100dvh - 64px));
	}
	.cs-panel {
		min-width: 0;
		outline: none;
	}

	.cs-fields {
		display: grid;
		gap: 20px;
		margin-bottom: 24px;
	}
	.cs-field {
		min-width: 0;
	}
	.cs-name > input {
		min-width: 0;
	}
	/* Starts as a 38px form field and grows line by line, up to five lines, then scrolls. */
	textarea.cs-description {
		min-height: 38px;
		max-height: calc(118px * var(--w-fs));
		resize: none;
		field-sizing: content;
	}
	.cs-prefix {
		flex: none;
		color: var(--w-sig);
		font: 400 calc(16px * var(--w-fs)) / 1 var(--w-sans);
	}
	.cs-number {
		width: 120px;
	}

	/* A titled group inside a panel: serif subhead, one hint line, its rows below. */
	.cs-section {
		margin-top: 32px;
	}
	.cs-section__title {
		margin: 0;
		color: var(--w-text);
		font: var(--w-t-subhead);
	}
	.cs-section__hint {
		margin: 4px 0 14px;
		color: var(--w-mute);
		font: var(--w-t-small);
		text-wrap: pretty;
	}
	/* The danger zone is a hairline section (its rows' rules), never a box or a seal. */
	.cs-danger summary {
		cursor: pointer;
		color: var(--w-danger);
		padding-block: 12px;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.cs-danger summary:focus-visible {
		outline: 2px solid var(--w-accent);
	}
	.cs-danger[open] .cs-section__title {
		margin-bottom: 12px;
	}
	.cs-rows + .cs-section {
		margin-top: 32px;
	}

	.cs-lore {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 16px 20px;
	}
	.cs-field--wide {
		grid-column: 1 / -1;
	}
	.cs-lore :global(.w-select) {
		width: 100%;
	}
	.cs-hint {
		display: block;
		margin: 6px 0 0;
	}
	.cs-lore + .cs-rows {
		margin-top: 20px;
	}
	.cs-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		margin-top: 16px;
	}

	.cs-ai-warning { color: var(--w-text); }
	/* On a phone a control that does not fit beside its words drops under them, as on a Settings page. */
	@media (max-width: 640px) {
		.cs-panel .w-srow { display: flex; flex-wrap: wrap; gap: 10px 16px; }
		.cs-panel .w-srow__text { flex: 1 1 200px; }
		.cs-panel .w-srow__control { max-width: 100%; margin-left: auto; }
	}
	.cs-fact {
		color: var(--w-text);
		font: var(--w-t-ui);
		white-space: nowrap;
	}
	.cs-status {
		margin: 12px 0 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.cs-actions .cs-status {
		margin: 0;
	}
	.cs-skel {
		width: 160px;
	}
	.w-srows :global(.cs-notice),
	.cs-section :global(.cs-notice) {
		margin: 12px 0;
	}

	.cs-unsaved {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	/* The scrolling body ends with a little room above the footer. */
	.cs-foot {
		padding-top: 16px;
	}

	.w-sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		padding: 0;
		margin: -1px;
		overflow: hidden;
		clip: rect(0 0 0 0);
		white-space: nowrap;
		border: 0;
	}

	@media (max-width: 640px) {
		.cs-layout {
			grid-template-columns: minmax(0, 1fr);
			row-gap: 20px;
		}
		.cs-tabs {
			position: static;
			flex-direction: row;
			justify-self: start;
		}
		.cs-tabs > button {
			width: auto;
		}
		.cs-tabs > button :global(svg) { display: none; }
		.cs-lore {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
