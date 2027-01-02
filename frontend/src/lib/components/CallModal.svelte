<script lang="ts">
	import { bindMediaStream } from '$lib/mediaStreamBinding';
	import { _ } from '$lib/i18n';
	import { fade } from 'svelte/transition';
	import { socket, getSocket, users, serverMembers, currentUser, currentChannel, channels, switchChannel, voiceChannelMembers } from '$lib/socket';
	import { personById } from '$lib/callPeople';
	import { authSessionGeneration } from '$lib/authSession';
	import { brandName } from '$lib/branding';
	import { layoutStore } from '$lib/layoutStore';
	import {
		incomingCall,
		outgoingCall,
		groupCallRingingTargets,
		isInCall,
		channelCallPanelOpen,
		channelCallPanelSessionId,
		activeVoiceChannel,
		activeGroupCall,
		isMuted,
		isDeafened,
		isVideoOff,
		isLocalSpeaking,
		activeCalls,
		isSharing,
		callMode,
		answerCall,
		cancelOutgoingCall,
		rejectCall,
		dismissChannelCallPanel,
		stopGroupCallRingingTarget,
		endCall,
		toggleMute,
		toggleDeafen,
		toggleVideo,
		turnCamera,
		cameraFacing,
		startScreenShare,
		stopScreenShare,
		canScreenShare,
		localStream,
		listeningVoiceChannels,
		connectionState,
		callTransportState,
		callConnectionDiagnostics,
		spatialAudioRuntimeStatus,
		spatialAudioDiagnostics,
		speakingUsers,
		spatialSeatDebugState,
		toggleSpatialAudioEnabled,
		callLockViews,
		callOfflineNotice,
		screenShares as allScreenShares
	} from '$lib/calling';
	import {
		selectedRemoteVideo as wabidbRemoteVideoStreams,
		selectedLocalVideo as wabidbLocalPreviewStreams,
		selectedLocalVideoActive as wabidbLocalVideoActive,
		selectedScreenShares as screenShares,
		selectedLocalScreenStream as localScreenStream,
		mediaViewSessionId
	} from '$lib/callingVideoState';
	import { videoStreamKey } from '$lib/pictureStreams';
	import { wabidbPictureTrouble } from '$lib/pictureTrouble';
	import ContextMenu from '$lib/components/context-menu/ContextMenu.svelte';
	import type { ContextMenuItem } from '$lib/context-menu/types';
	import {
		computeCallLayout,
		DEFAULT_ACTIVE_SPEAKER_STATE,
		tileOwnerParticipantId,
		type ActiveSpeakerState
	} from '$lib/callLayoutManager';
	import {
		formatRecordingElapsed,
		formatRecordingPresenceCopy,
		isSameIdList,
		isSameSpeakerState,
		sanitizePinnedIds,
		debugSeatStyle
	} from './callModalHelpers';
	import {
		buildActiveSpeakerLevels,
		buildParticipants,
		buildRenderTiles,
		buildWabidbAwareParticipants,
		buildWabidbScreenShares,
		buildShares,
		straightWay,
		type RenderTile
	} from '$lib/callRenderModel';
	import {
		directCallRecordingParticipants,
		groupCallRecordingParticipants,
		namesRecorders,
		voiceCallRecordingParticipants
	} from '$lib/callRecordingPresence';
	import { callRecordingState, confirmLeaveWhileRecording } from '$lib/callRecording';
	import { showCallNotification, playCallRingtone, stopCallRingtone } from '$lib/notifications';
	import { queueWhiteboardImport } from '$lib/whiteboard/whiteboardSurface';
	import { boardOfCall } from '$lib/callBoard';
	import { brokenShare, forgetBrokenShare } from '$lib/callingScreenShare';
	import {
		PRESENTER_OVERLAY_COLORS,
		PRESENTER_OVERLAY_WIDTHS,
		clonePresenterOverlayElements,
		type PresenterOverlayElement,
		type PresenterOverlayTool
	} from '$lib/calling/presenterOverlay';
	import PresenterOverlayCanvas from './PresenterOverlayCanvas.svelte';
	import CallParticipantGrid from './CallParticipantGrid.svelte';
	import { followStreamBottom, streamScrollerFor } from './chat/composerGeometry';
	import CallLockLine from './CallLockLine.svelte';
	import { callLockWords } from '$lib/callLockWords';
	import WeakLineNote from './WeakLineNote.svelte';
	import CallStage from './CallStage.svelte';
	import { callSessions, focusedCallSessionId } from '$lib/callSessionManager';
	import { CALL_ROUTE_LABELS, callRoute } from '$lib/callRoute';
	import { callConnectionDetailsOpen, leaveCall as leaveViewedCall, openConnectionDetails } from '$lib/callSurfaces';
	import { keepLeavePlacesQuiet } from '$lib/leaveKeys';
	import { activeWorkspaceView, selectWorkspaceView } from '$lib/workspaceNavigationState';
	import { workspaceViewSelect } from '$lib/workspaceViewBridge';
	import { callDevices, lookForCallDevices, pickCallDevice } from '$lib/callDevices';
	import { throughCallSpeaker } from '$lib/callSpeaker';
	import CallControls from './CallControls.svelte';
	import { stampInitial } from './userPopoutModel';
	import RecordKey from './RecordKey.svelte';
	import IncomingCallModal from './IncomingCallModal.svelte';
	import OutgoingCallModal from './OutgoingCallModal.svelte';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';
	import Tooltip from './ui/Tooltip.svelte';
	import type { MenuEntry } from './context-menu/ContextMenu.svelte';
	import {
		CAPTURE_FAILED_WORDS,
		connectionWords,
		cornerBar,
		dockCallPanel,
		followPlaceUnderCall,
		minimizedCallLabel,
		peopleCountLabel,
		recordingNoteWords,
		recordingReadout,
		shownConnectionState
	} from '$lib/callShell';
	import { onDestroy, onMount, afterUpdate } from 'svelte';

	type CallViewportMode = 'embedded' | 'focus' | 'docked';

	/** Developer instruments (spatial seat debug, relay counters) exist only in dev builds (§9.4). */
	const isDevBuild = import.meta.env.DEV;

	/** A phone or a tablet: one camera on each side. On a computer the list of cameras is the way, and its only one may also say "user". */
	const forFingers = window.matchMedia('(pointer: coarse)').matches;

	let callNotification: Notification | null = null;
	let lastIncomingCallToken: string | null = null;
	let lastRingtoneToken: string | null = null;
	let callViewportMode: CallViewportMode = 'docked';
	let hatchOpen = false;
	let pinnedTileIds: string[] = [];
	let activeSpeakerState: ActiveSpeakerState = { ...DEFAULT_ACTIVE_SPEAKER_STATE };
	let wasInCall = false;
	let wasChannelPanelOpen = false;
	let ringingMenuOpen = false;
	let ringingMenuX = 0;
	let ringingMenuY = 0;
	let ringingMenuTarget: { stableUserId: string; username: string } | null = null;
	let callStageElement: HTMLDivElement | null = null;
	let captureBusy = false;
	let captureFeedback = '';
	let captureFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
	let presenterOverlayVisible = false;
	let presenterOverlayTool: PresenterOverlayTool = 'pen';
	let presenterOverlayColor: string = PRESENTER_OVERLAY_COLORS[0];
	let presenterOverlayStrokeWidth: number = PRESENTER_OVERLAY_WIDTHS[1];
	let activePresenterOverlayTileId = '';
	let presenterOverlayElementsByTile: Record<string, PresenterOverlayElement[]> = {};
	let presenterOverlayUndoByTile: Record<string, PresenterOverlayElement[][]> = {};
	let presenterOverlayRedoByTile: Record<string, PresenterOverlayElement[][]> = {};
	let showSpatialDebugOverlay = false;
	/** The spatial seat map lives in the stage; it is opened from the header's Call options. */
	let spatialSeatsOpen = false;

	const PRESENTER_OVERLAY_MAX_HISTORY = 24;
	const presenterOverlayTools: PresenterOverlayTool[] = ['pen', 'arrow', 'rect', 'ellipse'];

	$: spatialAudioActive = $spatialAudioRuntimeStatus.active;
	$: sharesWithSound = $allScreenShares.filter((share) => share.stream.getAudioTracks().length > 0);
	$: spatialQuickToggleVisible = $spatialAudioRuntimeStatus.quickToggleVisible;
	// Stage targeting (2026-09-07): the panel shows the session the user
	// clicked from the roster, falling back to the focused session. Lets a
	// BACKGROUND channel call be viewed without changing transmit focus.
	$: stageSession = (() => {
		const targeted = $channelCallPanelSessionId;
		if (targeted) {
			const session = $callSessions.get(targeted);
			if (session) return session;
		}
		return $focusedCallSessionId ? $callSessions.get($focusedCallSessionId) : null;
	})();
	$: hasChannelStage = Boolean(stageSession && stageSession.kind === 'channel');
	$: stageRoute = callRoute(stageSession?.transport, $callConnectionDiagnostics);
	// Channel stage counts as a live surface even when the legacy isInCall
	// flag is false (listen-only joins never set it).
	$: callSurfaceLive = $isInCall || hasChannelStage;
	// The docked bar is the minimized DM / group call. A minimized channel call (or a listen-only
	// room, which never sets isInCall) lives in the sidebar's voice status and the Calls panel. While
	// a call out of a voice room still rings there is only that room, and the call has its own box.
	$: showDockedBar = $isInCall && callViewportMode === 'docked' && $callMode !== 'channel' && !hasChannelStage;
	$: ownCallRuns = [...$callSessions.values()].some(({ kind }) => kind !== 'channel');
	$: showCallShell = callSurfaceLive && callViewportMode !== 'docked';
	// Resolve the real channel name — joinVoiceChannel stores the raw id in
	// activeVoiceChannel, so look the display name up in the channel list.
	$: activeVoiceChannelName =
		$channels.find((channel) => channel.id === $activeVoiceChannel?.id)?.name ??
		$activeVoiceChannel?.name ??
		'';
	// Full window with the hatch open leaves the sidebar and the companion column visible. The
	// companion's real reserved width is the shell's --w-dock-w (0 for a stowed pin) plus the rail,
	// read in CSS; only the sidebar side is known here.
	$: focusHatchInsetLeft = !$layoutStore.isMobile && $layoutStore.navDock === 'left' ? $layoutStore.channelSidebarWidth : 0;
	$: focusHatchInsetRight = !$layoutStore.isMobile && $layoutStore.navDock === 'right' ? $layoutStore.channelSidebarWidth : 0;

	// Header (§8.5): the room's name, how many people, and connection trouble in plain words.
	$: stageChannelId = hasChannelStage && stageSession ? (stageSession.channelId ?? stageSession.id) : null;
	$: callTitle = stageChannelId && stageSession
		? ($channels.find((channel) => channel.id === stageChannelId)?.name ?? stageSession.name ?? $_('call_modal.voice_room'))
		: $callMode === 'group'
			? ($activeGroupCall?.name || $_('call_modal.group_call'))
			: others.length
				? $_('call_modal.call_with', { values: { name: others[0].label } })
				: $callMode === 'channel' && activeVoiceChannelName
					? activeVoiceChannelName
					: $_('call_modal.call');
	$: callPeopleCount = stageChannelId && stageSession
		? (($voiceChannelMembers[stageChannelId] ?? []).length || stageSession.participants.length)
		: $callMode === 'channel' && $activeVoiceChannel?.id
			? (($voiceChannelMembers[$activeVoiceChannel.id] ?? []).length || 1 + others.length)
			: 1 + others.length;
	$: callPeopleLabel = peopleCountLabel(callPeopleCount);
	$: dockedRegionLabel = minimizedCallLabel(callTitle);
	$: callStatusWords = connectionWords(shownConnectionState(stageSession, $connectionState, $isInCall)) ?? ($wabidbPictureTrouble.get(stageChannelId ?? $mediaViewSessionId ?? '')?.has('own:voice') ? $_('calls.no_signal') : null);
	// Small, it says so in a word. The sentence and the question are in the open call (CallLockLine.svelte).
	$: shownCallId = stageSession?.id ?? $mediaViewSessionId ?? '';
	$: lockWords = callLockWords($callLockViews[shownCallId]);
	$: dockedLock = lockWords && !lockWords.soonOver ? { icon: lockWords.icon, words: $_(lockWords.answer || lockWords.icon === 'warn' ? 'calls.lock_needs_you' : lockWords.state) } : null;
	$: compactDock = $layoutStore.isMobile;
	// The camera store defaults to "on" outside a call; a listen-only room has no camera to show.
	$: cameraOn = $isInCall && !$isVideoOff;
	$: callOptionsItems = [
		{
			id: 'spatial',
			label: $_('call_modal.opt_spatial'),
			role: 'menuitemcheckbox',
			checked: spatialAudioActive,
			hint: $_('call_modal.opt_spatial_hint'),
			onSelect: toggleSpatialAudioEnabled
		},
		{
			id: 'seats',
			label: $_('call_modal.opt_arrange_seats'),
			icon: 'users',
			hidden: !(hasChannelStage && spatialAudioActive),
			onSelect: () => {
				spatialSeatsOpen = true;
			}
		},
		{ id: 'sep-settings', type: 'separator' },
		{
			id: 'audio-settings',
			label: $_('call_modal.opt_audio_settings'),
			icon: 'gear',
			onSelect: () => {
				window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: 'audio' } }));
			}
		},
		{
			// Route, latency and packet loss live on the Calls page (one surface, §8.5, §9.5); opening
			// them docks the call so that page is what center stage shows.
			id: 'connection-details',
			label: $_('call_modal.opt_connection_details'),
			icon: 'signal',
			hint: stageRoute ? $_(CALL_ROUTE_LABELS[stageRoute]) : undefined,
			onSelect: openConnectionDetails
		},
		{ id: 'dev', type: 'kicker', label: $_('call_modal.opt_developer'), hidden: !isDevBuild },
		{
			id: 'spatial-debug',
			label: $_('call_modal.opt_spatial_debug'),
			role: 'menuitemcheckbox',
			checked: showSpatialDebugOverlay,
			hidden: !isDevBuild,
			onSelect: handleToggleSpatialDebug
		}
	] satisfies MenuEntry[];

	// Over the server nobody has a connection of their own: there the call's own list says who is in it.
	$: shownCall = $callSessions.get($mediaViewSessionId ?? '');
	$: participants = buildWabidbAwareParticipants(
		buildParticipants($activeCalls, $isInCall, $localStream, $isVideoOff, shownCall && shownCall.kind !== 'channel' ? shownCall.participants : []),
		$wabidbRemoteVideoStreams,
		$wabidbLocalVideoActive ? ($wabidbLocalPreviewStreams.get('camera') ?? null) : null,
		$wabidbLocalVideoActive ? ($wabidbLocalPreviewStreams.get('screen') ?? null) : null,
		$voiceChannelMembers
	);
	$: others = participants.filter((one) => !one.isLocal);
	$: shares = (() => {
		// Roster + call labels for wabidb share tiles ("Alice's Screen" instead
		// of the generic "Shared Screen" — the lane keys carry only ids).
		const displayNames: Record<string, string> = {};
		for (const memberList of Object.values($voiceChannelMembers)) {
			for (const member of memberList) {
				if (member.username) displayNames[member.userId] = member.username;
			}
		}
		for (const one of others) displayNames[one.id] = one.label;
		const base = buildShares($screenShares, $isSharing, $localScreenStream);
		const wabidbShares = buildWabidbScreenShares(
			$wabidbRemoteVideoStreams,
			$wabidbLocalVideoActive ? ($wabidbLocalPreviewStreams.get('screen') ?? null) : null,
			displayNames
		);
		if (wabidbShares.length === 0) return base;
		// Prefer the wabidb local screen preview over the P2P one when both exist.
		const merged = [
			...base.filter((s) => !(s.isLocal && s.id === 'local' && wabidbShares.some((w) => w.isLocal))),
			...wabidbShares.filter((w) => !w.isLocal)
		];
		const seen = new Set<string>();
		return merged.filter((s) => (seen.has(s.participantId + (s.isLocal ? ':local' : '')) ? false : (seen.add(s.participantId + (s.isLocal ? ':local' : '')), true)));
	})();
	$: renderTiles = buildRenderTiles(participants, shares);
	$: tileById = new Map(renderTiles.map((tile) => [tile.id, tile]));
	$: straightCameras = $activeGroupCall ? renderTiles.filter((tile) => straightWay(tile, $wabidbRemoteVideoStreams) === 'open').map((tile) => videoStreamKey(tile.participantId)) : [];
	$: captureAvailable = shares.length > 0;
	$: activeSpeakerLevels = buildActiveSpeakerLevels(participants, $activeCalls, $isLocalSpeaking, $isMuted, $isDeafened, $speakingUsers);
	$: selfStableUserId =
		typeof $currentUser?.dbUserId === 'number'
			? `user-${$currentUser.dbUserId}`
			: ($currentUser?.id || null);
	$: channelScopeRecordingParticipants = (() => {
		const channelIds = new Set($listeningVoiceChannels);
		if ($activeVoiceChannel?.id) {
			channelIds.add($activeVoiceChannel.id);
		}
		const participantsByUserId = new Map<
			string,
			{ userId: string; socketId?: string; username?: string; profilePicture?: string }
		>();
		for (const channelId of channelIds) {
			for (const participant of $voiceCallRecordingParticipants[channelId] || []) {
				participantsByUserId.set(participant.userId, participant);
			}
		}
		return Array.from(participantsByUserId.values());
	})();
	$: activeScopeRecordingParticipants =
		$callMode === 'channel'
			? channelScopeRecordingParticipants
			: $callMode === 'group'
				? ($activeGroupCall?.id ? ($groupCallRecordingParticipants[$activeGroupCall.id] || []) : [])
				: $directCallRecordingParticipants;
	$: activeRecordingCount = activeScopeRecordingParticipants.length;
	$: showRecordingPresenceBanner =
		$callRecordingState.status === 'recording' ||
		$callRecordingState.status === 'saving' ||
		activeRecordingCount > 0;
	// One readout for everyone in the call: "Recording 02:14" (§8.5, §9.5).
	$: recordingPillText = recordingReadout(
		$callRecordingState.status,
		formatRecordingElapsed($callRecordingState.elapsedMs),
		activeRecordingCount,
		$callRecordingState.paused
	);
	// Who is recording, by name once the presence echo arrives; your own recording is named by its
	// state until then ("starting", then "You're recording" once the readout runs).
	$: recordingPresenceCopy = $callRecordingState.paused ? $_('recording.paused_note') : recordingNoteWords(
		$callRecordingState.status,
		$callRecordingState.elapsedMs,
		activeRecordingCount > 0 ? formatRecordingPresenceCopy(activeScopeRecordingParticipants, selfStableUserId) : ''
	);

	$: {
		const nextPins = sanitizePinnedIds(pinnedTileIds, tileById);
		if (!isSameIdList(nextPins, pinnedTileIds)) {
			pinnedTileIds = nextPins;
		}
	}

	$: layoutResult = computeCallLayout({
		participants: participants.map((participant) => ({
			id: participant.id,
			hasVideo: participant.hasVideo
		})),
		shares: shares.map((share) => ({
			id: share.id,
			participantId: share.participantId
		})),
		pins: pinnedTileIds,
		activeSpeakerLevels,
		nowMs: Date.now(),
		activeSpeakerState
	});

	afterUpdate(() => {
		if (!isSameSpeakerState(activeSpeakerState, layoutResult.nextActiveSpeakerState)) {
			activeSpeakerState = layoutResult.nextActiveSpeakerState;
		}
	});

	$: orderedTiles = layoutResult.tileIds
		.map((tileId) => tileById.get(tileId))
		.filter((tile): tile is RenderTile => Boolean(tile));
	$: presenterOverlayAvailable = orderedTiles.some((tile) => tile.kind === 'screen');
	$: presenterOverlayPreferredTileId =
		layoutResult.heroIds.find((tileId) => tileById.get(tileId)?.kind === 'screen') ||
		orderedTiles.find((tile) => tile.kind === 'screen')?.id ||
		'';
	$: if (!presenterOverlayAvailable) {
		presenterOverlayVisible = false;
		activePresenterOverlayTileId = '';
	} else if (
		!activePresenterOverlayTileId ||
		!orderedTiles.some((tile) => tile.id === activePresenterOverlayTileId && tile.kind === 'screen')
	) {
		activePresenterOverlayTileId = presenterOverlayPreferredTileId;
	}
	$: activePresenterOverlayElements = activePresenterOverlayTileId
		? presenterOverlayElementsByTile[activePresenterOverlayTileId] || []
		: [];
	$: presenterOverlayCanUndo =
		Boolean(activePresenterOverlayTileId) &&
		(presenterOverlayUndoByTile[activePresenterOverlayTileId]?.length || 0) > 0;
	$: presenterOverlayCanRedo =
		Boolean(activePresenterOverlayTileId) &&
		(presenterOverlayRedoByTile[activePresenterOverlayTileId]?.length || 0) > 0;
	$: presenterOverlayActiveLabel =
		(activePresenterOverlayTileId && tileById.get(activePresenterOverlayTileId)?.label) || $_('call_modal.screen');
	$: ringingMenuItems = ringingMenuTarget
		? ([
			{
				id: 'stop-ringing',
				label: $_('call_modal.stop_ringing'),
				icon: 'phone',
				onSelect: () => handleStopRinging(ringingMenuTarget)
			}
		] satisfies ContextMenuItem[])
		: [];

	$: {
		if ($isInCall && !wasInCall) {
			// Auto-spawn contract: the join path itself decides whether the panel
			// opens (autoOpenChannelCallPanel) — do NOT force it closed here.
			callViewportMode = 'docked';
			hatchOpen = false;
			pinnedTileIds = [];
			activeSpeakerState = { ...DEFAULT_ACTIVE_SPEAKER_STATE };
			presenterOverlayVisible = false;
			presenterOverlayTool = 'pen';
			presenterOverlayColor = PRESENTER_OVERLAY_COLORS[0];
			presenterOverlayStrokeWidth = PRESENTER_OVERLAY_WIDTHS[1];
			activePresenterOverlayTileId = '';
			presenterOverlayElementsByTile = {};
			presenterOverlayUndoByTile = {};
			presenterOverlayRedoByTile = {};
			showSpatialDebugOverlay = false;
		}
		if (!$isInCall && wasInCall) {
			callViewportMode = 'docked';
			hatchOpen = false;
			pinnedTileIds = [];
			activeSpeakerState = { ...DEFAULT_ACTIVE_SPEAKER_STATE };
			presenterOverlayVisible = false;
			presenterOverlayTool = 'pen';
			presenterOverlayColor = PRESENTER_OVERLAY_COLORS[0];
			presenterOverlayStrokeWidth = PRESENTER_OVERLAY_WIDTHS[1];
			activePresenterOverlayTileId = '';
			presenterOverlayElementsByTile = {};
			presenterOverlayUndoByTile = {};
			presenterOverlayRedoByTile = {};
			showSpatialDebugOverlay = false;
		}
		wasInCall = $isInCall;
	}
	$: if (!$isInCall && showSpatialDebugOverlay) {
		showSpatialDebugOverlay = false;
	}

	// Auto-spawn (decision 2026-08-26, reverses docked-first): every join/answer
	// path opens the embedded panel via autoOpenChannelCallPanel, and this
	// transition docks it in when the store flips true while in-call. Leaving
	// the call auto-dissolves it via the teardown paths. The sidebar's
	// openChannelCallPanel click remains user intent and keeps working.
	$: if (callSurfaceLive && $channelCallPanelOpen && callViewportMode === 'docked') {
		callViewportMode = 'embedded';
	}

	// Auto-dock when the user navigates away from the voice channel to a text channel
	$: {
		if (wasChannelPanelOpen && !$channelCallPanelOpen && callViewportMode !== 'docked') {
			callViewportMode = 'docked';
		}
		wasChannelPanelOpen = $channelCallPanelOpen;
	}

	// Center stage owns the selected workspace: while the call covers the stage, choosing another
	// place (a folio word, Ctrl K, a channel, a DM in center stage, Open whiteboard) docks the call,
	// so the stage shows what the masthead now names. The sidebar voice room (second click), the
	// live strip and the minimized card's Open bring it back.
	$: stagePlace = `${$activeWorkspaceView}|${$currentChannel ?? ''}|${$layoutStore.centerDmChannelId ?? ''}`;
	$: followStagePlace(showCallShell, stagePlace);
	// Connection details live on the Calls page (one surface, §9.5): opening them, from the call's
	// options, the Calls masthead or the sidebar voice status, uncovers that page.
	$: followConnectionDetails($callConnectionDetailsOpen);

	$: {
		const incomingToken = $incomingCall
			? `${$incomingCall.channelId || $incomingCall.userId}:${$incomingCall.isVideoCall ? 'video' : 'voice'}`
			: null;
		const outgoingToken = $outgoingCall
			? `${$outgoingCall.channelId || $outgoingCall.targetUserId || 'pending'}:${$outgoingCall.isVideoCall ? 'video' : 'voice'}`
			: null;
		const ringtoneToken = incomingToken || outgoingToken;
		if (ringtoneToken && ringtoneToken !== lastRingtoneToken) {
			playCallRingtone();
		}
		if (!ringtoneToken && lastRingtoneToken) {
			stopCallRingtone();
		}
		lastRingtoneToken = ringtoneToken;
		if (incomingToken && incomingToken !== lastIncomingCallToken) {
			callNotification?.close();
			callNotification = showCallNotification(
				$incomingCall!.channelName ? `${$incomingCall!.username} • ${$incomingCall!.channelName}` : $incomingCall!.username,
				$incomingCall!.isVideoCall,
				() => void handleAnswer(),
				() => handleReject()
			);
		}
		if (!incomingToken && lastIncomingCallToken) {
			stopCallRingtone();
			callNotification?.close();
			callNotification = null;
		}
		lastIncomingCallToken = incomingToken;
	}


	async function handleAnswer() {
		if (!$incomingCall || !$socket) return;
		await answerCall($socket, $incomingCall.userId, $incomingCall.isVideoCall, {
			channelId: $incomingCall.channelId,
			channelName: $incomingCall.channelName,
			localDisplayName: $currentUser?.username || `${brandName} User`
		});
	}

	function handleReject() {
		if (!$incomingCall) return;
		rejectCall($socket, $incomingCall.userId, { channelId: $incomingCall.channelId });
	}

	function handleCancelOutgoing() {
		if (!$outgoingCall) return;
		cancelOutgoingCall($socket);
	}

	async function handleEndCall() {
		if (stageSession) {
			// Viewing a background call is not a request to hang up the
			// foreground group/direct call. The shared action retains the
			// recording guard and supports offline voice-intent cancellation.
			if (!(await leaveViewedCall(stageSession))) return;
		} else {
			if (!(await confirmLeaveWhileRecording())) return;
			endCall($socket || getSocket());
		}
		hatchOpen = false;
		pinnedTileIds = [];
	}

	function handleToggleMute() {
		toggleMute();
	}

	function handleToggleDeafen() {
		toggleDeafen();
	}

	function handleToggleSpatialDebug(): void {
		showSpatialDebugOverlay = !showSpatialDebugOverlay;
		// The debug overlay only renders inside the expanded call shell, so
		// spring the docked bar open if the user enabled it from docked state.
		if (showSpatialDebugOverlay && callViewportMode === 'docked') {
			setViewportMode('embedded');
		}
	}

	async function handleToggleVideo() {
		await toggleVideo($socket || undefined);
	}

	async function handleToggleScreenShare() {
		if ($isSharing) {
			stopScreenShare($socket);
		} else {
			try {
				await startScreenShare($socket);
			} catch {
				// startScreenShare already logs; swallow here to prevent PWA crash
			}
		}
	}

	const NO_BOARD_WORDS = {
		'no-chat': 'call_modal.board_no_chat', encrypted: 'call_modal.board_encrypted',
		'not-readable': 'call_modal.board_not_readable', unknown: 'call_modal.board_unknown'
	};
	/** Whose board this call uses. Says why when it has none. `sends`: a picture is to go there. */
	async function boardOfThisCall(session: typeof stageSession, sends = false): Promise<string | null> {
		const signIn = authSessionGeneration();
		const board = await boardOfCall(session, $channels, sends);
		if (authSessionGeneration() !== signIn) return null;
		if ('channelId' in board) return board.channelId;
		setCaptureFeedback($_(NO_BOARD_WORDS[board.none]));
		return null;
	}

	async function openWhiteboardFromCall(): Promise<void> {
		const session = stageSession, place = stagePlace;
		setCaptureFeedback($_('common.loading'));
		const channelId = await boardOfThisCall(session);
		if (!channelId) return;
		setCaptureFeedback('');
		// Whoever has hung up or gone somewhere else while the server was asked stays there.
		if (stageSession?.id !== session?.id || stagePlace !== place) return;
		switchChannel(channelId);
		if ($currentChannel !== channelId) return; // no longer in that group
		// The shell's own way: it comes in front of Calls, a private chat or Server home, and docks the call.
		($workspaceViewSelect ?? selectWorkspaceView)('whiteboard');
	}

	function clearCaptureFeedbackTimer(): void {
		if (!captureFeedbackTimer) return;
		clearTimeout(captureFeedbackTimer);
		captureFeedbackTimer = null;
	}

	function setCaptureFeedback(message: string): void {
		captureFeedback = message;
		clearCaptureFeedbackTimer();
		if (!message) return;
		captureFeedbackTimer = setTimeout(() => {
			captureFeedback = '';
			captureFeedbackTimer = null;
		}, 4000);
	}

	function findScreenCaptureVideo(): HTMLVideoElement | null {
		if (!callStageElement) return null;
		return (
			callStageElement.querySelector('.media-tile.hero video.tile-video.contain') ||
			callStageElement.querySelector('video.tile-video.contain') ||
			callStageElement.querySelector('.cstage-hero-item video') // a voice room, see CallStage
		) as HTMLVideoElement | null;
	}

	function getPresenterOverlayElements(tileId: string): PresenterOverlayElement[] {
		return presenterOverlayElementsByTile[tileId] || [];
	}

	function setPresenterOverlayElements(
		tileId: string,
		nextElements: PresenterOverlayElement[],
		options: { recordHistory?: boolean } = {}
	): void {
		if (!tileId) return;
		const { recordHistory = true } = options;
		const previous = clonePresenterOverlayElements(getPresenterOverlayElements(tileId));
		const next = clonePresenterOverlayElements(nextElements);

		presenterOverlayElementsByTile = {
			...presenterOverlayElementsByTile,
			[tileId]: next
		};

		if (!recordHistory) return;

		const nextUndo = [...(presenterOverlayUndoByTile[tileId] || []), previous];
		while (nextUndo.length > PRESENTER_OVERLAY_MAX_HISTORY) nextUndo.shift();
		presenterOverlayUndoByTile = {
			...presenterOverlayUndoByTile,
			[tileId]: nextUndo
		};
		presenterOverlayRedoByTile = {
			...presenterOverlayRedoByTile,
			[tileId]: []
		};
	}

	function activatePresenterOverlayTile(tileId: string): void {
		if (!tileId) return;
		activePresenterOverlayTileId = tileId;
	}

	function togglePresenterOverlay(): void {
		if (!presenterOverlayAvailable) return;
		presenterOverlayVisible = !presenterOverlayVisible;
		if (presenterOverlayVisible && !activePresenterOverlayTileId) {
			activePresenterOverlayTileId = presenterOverlayPreferredTileId;
		}
	}

	function clearPresenterOverlay(): void {
		if (!activePresenterOverlayTileId || activePresenterOverlayElements.length === 0) return;
		setPresenterOverlayElements(activePresenterOverlayTileId, []);
	}

	function undoPresenterOverlay(): void {
		if (!activePresenterOverlayTileId) return;
		const undoStack = [...(presenterOverlayUndoByTile[activePresenterOverlayTileId] || [])];
		if (undoStack.length === 0) return;
		const previous = undoStack.pop() || [];
		const current = clonePresenterOverlayElements(getPresenterOverlayElements(activePresenterOverlayTileId));
		presenterOverlayUndoByTile = {
			...presenterOverlayUndoByTile,
			[activePresenterOverlayTileId]: undoStack
		};
		presenterOverlayRedoByTile = {
			...presenterOverlayRedoByTile,
			[activePresenterOverlayTileId]: [
				...(presenterOverlayRedoByTile[activePresenterOverlayTileId] || []),
				current
			]
		};
		presenterOverlayElementsByTile = {
			...presenterOverlayElementsByTile,
			[activePresenterOverlayTileId]: clonePresenterOverlayElements(previous)
		};
	}

	function redoPresenterOverlay(): void {
		if (!activePresenterOverlayTileId) return;
		const redoStack = [...(presenterOverlayRedoByTile[activePresenterOverlayTileId] || [])];
		if (redoStack.length === 0) return;
		const next = redoStack.pop() || [];
		const current = clonePresenterOverlayElements(getPresenterOverlayElements(activePresenterOverlayTileId));
		presenterOverlayRedoByTile = {
			...presenterOverlayRedoByTile,
			[activePresenterOverlayTileId]: redoStack
		};
		presenterOverlayUndoByTile = {
			...presenterOverlayUndoByTile,
			[activePresenterOverlayTileId]: [
				...(presenterOverlayUndoByTile[activePresenterOverlayTileId] || []),
				current
			]
		};
		presenterOverlayElementsByTile = {
			...presenterOverlayElementsByTile,
			[activePresenterOverlayTileId]: clonePresenterOverlayElements(next)
		};
	}

	function escapeAttributeSelectorValue(value: string): string {
		if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
			return CSS.escape(value);
		}
		return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
	}

	function findPresenterOverlayTileElement(tileId: string): HTMLElement | null {
		if (!callStageElement || !tileId) return null;
		return callStageElement.querySelector(
			`.media-tile[data-tile-id="${escapeAttributeSelectorValue(tileId)}"]`
		) as HTMLElement | null;
	}

	function findCompositeCaptureTile(): HTMLElement | null {
		if (!presenterOverlayVisible || !activePresenterOverlayTileId) return null;
		return findPresenterOverlayTileElement(activePresenterOverlayTileId);
	}

	async function captureCompositeTileFrame(tileElement: HTMLElement): Promise<Blob> {
		const video = tileElement.querySelector('video.tile-video') as HTMLVideoElement | null;
		if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
			throw new Error('No active screen frame is ready to capture.');
		}

		const canvas = document.createElement('canvas');
		canvas.width = video.videoWidth;
		canvas.height = video.videoHeight;
		const ctx = canvas.getContext('2d');
		if (!ctx) {
			throw new Error('Capture canvas is unavailable.');
		}

		ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
		const overlayCanvas = tileElement.querySelector(
			'canvas[data-presenter-overlay-canvas="true"]'
		) as HTMLCanvasElement | null;
		if (overlayCanvas) {
			ctx.drawImage(overlayCanvas, 0, 0, canvas.width, canvas.height);
		}

		return await new Promise<Blob>((resolve, reject) => {
			canvas.toBlob((nextBlob) => {
				if (nextBlob) resolve(nextBlob);
				else reject(new Error('Unable to serialize captured frame.'));
			}, 'image/png');
		});
	}

	async function handleCaptureToWhiteboard() {
		if (captureBusy) return;
		const session = stageSession;
		const video = findScreenCaptureVideo();
		if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
			setCaptureFeedback($_('call_modal.no_frame'));
			return;
		}

		captureBusy = true;
		setCaptureFeedback('');
		try {
			const compositeTile = findCompositeCaptureTile();
			const blob = compositeTile
				? await captureCompositeTileFrame(compositeTile)
				: await new Promise<Blob>((resolve, reject) => {
					const canvas = document.createElement('canvas');
					canvas.width = video.videoWidth;
					canvas.height = video.videoHeight;
					const ctx = canvas.getContext('2d');
					if (!ctx) {
						reject(new Error('Capture canvas is unavailable.'));
						return;
					}
					ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
					canvas.toBlob((nextBlob) => {
						if (nextBlob) resolve(nextBlob);
						else reject(new Error('Unable to serialize captured frame.'));
					}, 'image/png');
				});
			// Asked after the picture is taken: it is the one that was on the screen when the button was pressed.
			const channelId = await boardOfThisCall(session, true);
			if (!channelId) return;
			queueWhiteboardImport(
				channelId,
				new File([blob], `whiteboard-capture-${Date.now()}.png`, { type: 'image/png' }),
				'capture'
			);
			// That board may lie open under the call: then the picture goes up now.
			setCaptureFeedback($_($currentChannel === channelId && $activeWorkspaceView === 'whiteboard' ? 'call_modal.capture_goes_up' : 'call_modal.capture_queued'));
		} catch (error) {
			console.warn('[CallModal] capture to whiteboard failed:', error);
			setCaptureFeedback(CAPTURE_FAILED_WORDS);
		} finally {
			captureBusy = false;
		}
	}

	function setViewportMode(mode: CallViewportMode): void {
		callViewportMode = mode;
		if (mode === 'docked') {
			// User-initiated minimize: sticky for the rest of this call.
			dismissChannelCallPanel();
			hatchOpen = false;
			return;
		}
		channelCallPanelOpen.set(true);
		if (mode !== 'focus') {
			hatchOpen = false;
		}
	}

	function toggleHatch(): void {
		if (callViewportMode !== 'focus') return;
		hatchOpen = !hatchOpen;
	}

	/** The header's Minimize: the person dismisses the call, so it stays down for this call. */
	function minimizeToDocked(): void {
		callViewportMode = 'docked';
		hatchOpen = false;
		dockCallPanel('minimize', { close: () => channelCallPanelOpen.set(false), dismiss: dismissChannelCallPanel });
	}

	/**
	 * Navigation moved center stage somewhere else: the call docks with a plain close, exactly like
	 * the sidebar's text-channel click, so it is not a dismissal and a remote screen share can still
	 * bring it back (dockCallPanel).
	 */
	function dockForNavigation(): void {
		callViewportMode = 'docked';
		hatchOpen = false;
		dockCallPanel('navigation', { close: () => channelCallPanelOpen.set(false) });
	}

	// The place center stage showed when the call came up over it (see followPlaceUnderCall).
	let placeUnderCall: string | null = null;
	function followStagePlace(covering: boolean, place: string): void {
		const next = followPlaceUnderCall(placeUnderCall, place, covering);
		placeUnderCall = next.remembered;
		if (next.dock) dockForNavigation();
	}

	let connectionDetailsWereOpen = false;
	function followConnectionDetails(open: boolean): void {
		if (open && !connectionDetailsWereOpen && showCallShell) dockForNavigation();
		connectionDetailsWereOpen = open;
	}

	/**
	 * The call foot takes its height from the workspace above it; a stream that was showing its
	 * newest message keeps showing it (the composer's own rule for a growing field).
	 */
	function keepStreamAtLatest(node: HTMLElement) {
		const composer = node.parentElement?.querySelector(':scope > .chat-surface .composer');
		const scroller = streamScrollerFor(composer);
		if (scroller) followStreamBottom(scroller, node.offsetHeight);
		return {};
	}

	/**
	 * The embedded call and the minimized call foot are part of center stage. Under a held peek's
	 * scrim MainLayout makes the stage parts inert (both paint under that scrim too), so they follow
	 * the workspace beside them: inert while `.chat-surface` is. Full window is never covered.
	 */
	function followStageInert(node: HTMLElement, embedded: boolean) {
		let observer: MutationObserver | null = null;
		const surface = (): Element | null => node.parentElement?.querySelector(':scope > .chat-surface') ?? null;
		const sync = () => {
			if (embedded && surface()?.hasAttribute('inert')) node.setAttribute('inert', '');
			else node.removeAttribute('inert');
		};
		const watch = () => {
			observer?.disconnect();
			observer = null;
			const target = surface();
			if (embedded && target && typeof MutationObserver !== 'undefined') {
				observer = new MutationObserver(sync);
				observer.observe(target, { attributes: true, attributeFilter: ['inert'] });
			}
			sync();
		};
		watch();
		return {
			update(next: boolean) {
				embedded = next;
				watch();
			},
			destroy() {
				observer?.disconnect();
				node.removeAttribute('inert');
			}
		};
	}

	/** Full window fills the app window above every column; pressing it again returns to the stage. */
	function toggleFullWindow(): void {
		setViewportMode(callViewportMode === 'focus' ? 'embedded' : 'focus');
	}

	function closeHatch(): void {
		hatchOpen = false;
	}

	// --- WO-1b/WO-2a: audio + video relay diagnostics (Diag overlay row) ------
	let relayDiagTimer: ReturnType<typeof setInterval> | null = null;
	let relayAudioDiag = '';
	let relayVideoDiag = '';

	function refreshRelayDiagnostics(): void {
		void import('$lib/callingWabidb').then(
			({ getWabidbRelayDiagnostics, getWabidbLaneDiagnostics, formatWabidbLaneDiagnostics }) => {
				const relays = getWabidbRelayDiagnostics();
				let recv = 0;
				let dec = 0;
				let play = 0;
				let fail = 0;
			 let sent = 0;
				let ctx: string | null = null;
				for (const r of relays) {
					recv += r.recvEnvelopes ?? 0;
					sent += r.sentEnvelopes ?? 0;
					dec += r.decodeOk ?? 0;
					fail += r.decodeFail ?? 0;
					play += r.playedChunks ?? 0;
					ctx = ctx ?? r.audioContextState ?? null;
				}
				relayAudioDiag = `Audio: tx=${sent} rx=${recv} dec=${dec} play=${play}${fail ? ` err=${fail}` : ''} (ctx=${ctx ?? 'n/a'})`;
				relayVideoDiag = formatWabidbLaneDiagnostics(getWabidbLaneDiagnostics());
			}
		);
	}

	function startRelayDiagPolling(): void {
		if (relayDiagTimer) return;
		refreshRelayDiagnostics();
		relayDiagTimer = setInterval(refreshRelayDiagnostics, 1000);
	}

	function stopRelayDiagPolling(): void {
		if (relayDiagTimer) {
			clearInterval(relayDiagTimer);
			relayDiagTimer = null;
		}
		relayAudioDiag = '';
		relayVideoDiag = '';
	}

	$: if ($isInCall && showSpatialDebugOverlay) startRelayDiagPolling();
	$: if (!$isInCall || !showSpatialDebugOverlay) stopRelayDiagPolling();

	function togglePin(tileId: string): void {
		if (pinnedTileIds.includes(tileId)) {
			pinnedTileIds = pinnedTileIds.filter((id) => id !== tileId);
			return;
		}
		if (pinnedTileIds.length < 2) {
			pinnedTileIds = [...pinnedTileIds, tileId];
			return;
		}
		// Future hook: allow explicit pin-slot selection instead of evicting oldest.
		pinnedTileIds = [pinnedTileIds[1], tileId];
	}

	function isTilePinned(tileId: string): boolean {
		return pinnedTileIds.includes(tileId);
	}

	function isTileSpeaking(tile: RenderTile): boolean {
		if ($isDeafened) return false;
		if (tile.isLocal) return $isLocalSpeaking && !$isMuted;
		const owner = tileOwnerParticipantId(tile.id);
		return $speakingUsers.has(owner) || $activeCalls.some((call) => call.userId === owner && call.isSpeaking);
	}

	function openRingingMenu(event: MouseEvent, target: { stableUserId: string; username: string }) {
		event.preventDefault();
		event.stopPropagation();
		ringingMenuTarget = target;
		ringingMenuX = event.clientX;
		ringingMenuY = event.clientY;
		ringingMenuOpen = true;
	}

	function closeRingingMenu() {
		ringingMenuOpen = false;
		ringingMenuTarget = null;
	}

	function handleStopRinging(target: { stableUserId: string; username: string } | null) {
		const sock = $socket || getSocket();
		if (!sock || !target) return;
		stopGroupCallRingingTarget(sock, target.stableUserId);
		closeRingingMenu();
	}

	function personOf(tile: RenderTile): { avatarUrl: string | null; color: string | undefined; initial: string } {
		const user = tile.isLocal
			? $currentUser
			: personById([...$users, ...$serverMembers], tile.participantId) ?? $users.find((entry) => entry.username === tile.label);
		return { avatarUrl: user?.profilePicture || null, color: user?.color || undefined, initial: stampInitial(user?.username || tile.label) };
	}

	/** Of the one who calls or is called. `$:` and not `function`, so it comes in late too. */
	$: pictureOf = (id: string | undefined): string | undefined => id ? personById([...$users, ...$serverMembers], id)?.profilePicture : undefined;

	function handleKeydown(event: KeyboardEvent): void {
		if (event.key === 'Escape' && hatchOpen) {
			event.preventDefault();
			closeHatch();
		}
	}

	onMount(keepLeavePlacesQuiet);
	onDestroy(() => {
		stopCallRingtone();
		callNotification?.close();
		clearCaptureFeedbackTimer();
		stopRelayDiagPolling();
	});
</script>

<svelte:window on:keydown={handleKeydown} />

{#if $incomingCall}
	<IncomingCallModal
		caller={$incomingCall}
		picture={pictureOf($incomingCall.userId)}
		groupCallRingingTargets={$groupCallRingingTargets}
		scope={$incomingCall.channelId ? 'group' : 'direct'}
		onAnswer={handleAnswer}
		onReject={handleReject}
		onOpenRingingMenu={openRingingMenu}
	/>
{/if}

{#if $callOfflineNotice}
	<div class="call-offline-banner w-notice w-notice--warn" transition:fade={{ duration: 160 }} role="alert">
		<Icon name="warn" size={16} />
		<p class="w-notice__title">{$callOfflineNotice}</p>
		<div class="w-notice__actions">
			<button
				type="button"
				class="w-ibtn w-ibtn--sm"
				on:click={() => callOfflineNotice.set(null)}
				title={$_('call_modal.dismiss')}
				aria-label={$_('call_modal.dismiss_notice')}
			><Icon name="x" size={16} /></button>
		</div>
	</div>
{:else if $brokenShare}
	<div class="call-offline-banner w-notice w-notice--warn" transition:fade={{ duration: 160 }} role="alert">
		<Icon name="screen" size={16} />
		<p class="w-notice__title">{$_('calls.share_broke')}</p>
		<div class="w-notice__actions">
			{#if $brokenShare === 'again'}<button type="button" class="w-btn w-btn--sm" on:click={handleToggleScreenShare}>{$_('calls.share_again')}</button>{/if}
			<button
				type="button"
				class="w-ibtn w-ibtn--sm"
				on:click={forgetBrokenShare}
				title={$_('call_modal.dismiss')}
				aria-label={$_('call_modal.dismiss_notice')}
			><Icon name="x" size={16} /></button>
		</div>
	</div>
{/if}

{#if $isInCall && ($activeCalls.length > 0 || sharesWithSound.length > 0)}
	<div class="remote-audio-sink" aria-hidden="true">
		{#each $activeCalls as call (call.userId)}
			<audio
				autoplay
				playsinline
				muted={$isDeafened || spatialAudioActive}
				use:bindMediaStream={call.stream}
				use:throughCallSpeaker
			></audio>
		{/each}
		<!-- The tiles that show a shared screen are silent, so its sound plays here, too. -->
		{#each sharesWithSound as share (share.userId)}
			<audio
				autoplay
				playsinline
				muted={$isDeafened || spatialAudioActive}
				use:bindMediaStream={share.stream}
				use:throughCallSpeaker
			></audio>
		{/each}
	</div>
{/if}

{#if showDockedBar}
	<!-- The minimized DM / group call: the stage's call foot. It sits in the stage's flow below the
	     workspace (never over the newest message or the composer), with the call's name, its
	     people and the controls you reach for without opening it (§7.26). -->
	<div
		class="docked-bar"
		role="region"
		aria-label={dockedRegionLabel}
		use:followStageInert={true}
		use:keepStreamAtLatest
		use:cornerBar
	>
		<div class="docked-status">
			<span class="docked-live" aria-hidden="true"></span>
			<div class="docked-info">
				<span class="docked-channel">{callTitle}</span>
				<span class="docked-meta">{#if dockedLock}<span class="docked-lock" title={dockedLock.words}><Icon name={dockedLock.icon} size={12} /><span class:sr-only={dockedLock.icon === 'lock'}>{dockedLock.words}</span></span>{/if}{callPeopleLabel}{#if callStatusWords} · {callStatusWords}{/if}</span>
			</div>
			{#if recordingPillText}
				<span class="recording-pill" class:is-saving={$callRecordingState.status === 'saving'}>
					<span class="recording-dot" aria-hidden="true"></span>
					{recordingPillText}
				</span>
			{/if}
		</div>
		<div class="docked-actions">
			<button type="button" class="w-btn w-btn--sm" on:click={() => setViewportMode('embedded')}>{$_('call_modal.open')}</button>
			{#if !compactDock}<RecordKey />{/if}
			<button
				type="button"
				class="w-ibtn docked-mic"
				aria-label={$_('call_modal.mute_mic')}
				aria-pressed={$isMuted}
				title={$isMuted ? $_('call_modal.unmute_mic') : $_('call_modal.mute_mic')}
				on:click={handleToggleMute}
			><Icon name={$isMuted ? 'micOff' : 'mic'} /></button>
			<button
				type="button"
				class="w-ibtn docked-sound"
				aria-label={$_('call_modal.deafen')}
				aria-pressed={$isDeafened}
				title={$isDeafened ? $_('call_modal.sound_on') : $_('call_modal.deafen')}
				on:click={handleToggleDeafen}
			><Icon name={$isDeafened ? 'headphonesOff' : 'headphones'} /></button>
			<button type="button" class="w-btn w-btn--danger w-btn--sm docked-leave" data-leaves={stageSession?.id} on:click={handleEndCall}>
				<Icon name="phoneOff" />{$_('call_modal.leave')}
			</button>
		</div>
	</div>
{/if}

{#if showCallShell}
	<!-- Embedded: center stage below the masthead (folio and channel context stay). Full window:
	     the same call over the whole app window. Both share one header and one floating dock. -->
	<div
		class="call-shell"
		class:mode-embedded={callViewportMode === 'embedded'}
		class:mode-focus={callViewportMode === 'focus'}
		class:hatch-open={callViewportMode === 'focus' && hatchOpen}
		style={`--hatch-left: ${focusHatchInsetLeft}px; --hatch-right: ${focusHatchInsetRight}px;`}
		use:followStageInert={callViewportMode === 'embedded'}
	>
		{#if callViewportMode === 'focus' && hatchOpen}
			<button
				type="button"
				class="hatch-scrim"
				on:click={closeHatch}
				aria-label={$_('call_modal.close_hatch')}
			></button>
		{/if}

		<section class="call-room" aria-labelledby="call-head-title">
			<header class="call-head">
				<div class="call-head__lead">
					<span class="call-head__live" aria-hidden="true"></span>
					<h2 class="call-head__title" id="call-head-title">{callTitle}</h2>
					<span class="call-head__meta">{callPeopleLabel}</span>
					{#if callStatusWords}
						<span class="call-head__status" role="status">{callStatusWords}</span>
					{/if}
					{#if recordingPillText}
						<!-- The one recording readout, the same words as the minimized card (§9.5). It ticks
						     every second, so it is not a live region; the note below says who records. -->
						<span class="recording-pill call-head__recording" class:is-saving={$callRecordingState.status === 'saving'}>
							<span class="recording-dot" aria-hidden="true"></span>
							{recordingPillText}
						</span>
					{/if}
				</div>
				<div class="call-head__actions">
					<Tooltip text={$_('call_modal.call_options')} placement="bottom">
						<Menu items={callOptionsItems} label={$_('call_modal.call_options')} triggerLabel={$_('call_modal.call_options')} class="w-ibtn" align="end">
							<Icon name="more" />
						</Menu>
					</Tooltip>
					<Tooltip text={$_('call_modal.minimize')} placement="bottom">
						<button
							type="button"
							class="w-ibtn"
							aria-label={$_('call_modal.minimize')}
							on:click={minimizeToDocked}
						><Icon name="chevDown" /></button>
					</Tooltip>
					<Tooltip text={callViewportMode === 'focus' ? $_('call_modal.back_to_stage') : $_('call_modal.fill_window')} placement="bottom">
						<button
							type="button"
							class="w-ibtn"
							aria-label={$_('call_modal.full_window')}
							aria-pressed={callViewportMode === 'focus'}
							on:click={toggleFullWindow}
						><Icon name={callViewportMode === 'focus' ? 'collapse' : 'expand'} /></button>
					</Tooltip>
				</div>
			</header>

			<div class="call-lock-line"><CallLockLine callId={shownCallId} name={others[0]?.label ?? shownCall?.name ?? callTitle} onleave={handleEndCall} /></div>

			{#if showRecordingPresenceBanner && recordingPresenceCopy}
				<p class="call-recording-note" role="status" use:namesRecorders={activeScopeRecordingParticipants.map((one) => one.userId)}>{recordingPresenceCopy}</p>
			{/if}

			{#if $callMode === 'group' && $groupCallRingingTargets.length > 0}
				<div class="ringing-targets-panel">
					<span class="ringing-targets-label w-kicker">{$_('call_modal.still_ringing')}</span>
					<div class="ringing-targets-list">
						{#each $groupCallRingingTargets as target (target.stableUserId)}
							<button
								type="button"
								class="ringing-target-chip"
								title={$_('call_modal.manage_ringing', { values: { name: target.username } })}
								aria-haspopup="menu"
								on:click={(event) => openRingingMenu(event, target)}
								on:contextmenu={(event) => openRingingMenu(event, target)}
							>
								<span class="ringing-target-name">{target.username}</span>
								<span class="ringing-target-state">{$_('call_modal.ringing')}</span>
							</button>
						{/each}
					</div>
				</div>
			{/if}

			<div class="call-weak-line"><WeakLineNote callId={shownCallId} straight={hasChannelStage ? [] : straightCameras} /></div>

			<div class="call-stage" class:call-stage--grid={!hasChannelStage} bind:this={callStageElement}>
				{#if hasChannelStage && stageSession}
					<!-- Phase 3 + 2026-09-07 stage targeting: the clicked session's
					     stage — the audio room of stamps, video/screen tiles, spatial seats. -->
					<CallStage
						session={stageSession}
						spatialEnabled={spatialAudioActive}
						bind:seatsOpen={spatialSeatsOpen}
					/>
				{:else}
				<CallParticipantGrid
					{orderedTiles}
					layoutTemplate={layoutResult.template}
					{pinnedTileIds}
					isSpeaking={isTileSpeaking}
					{personOf}
					onPin={togglePin}
					{presenterOverlayVisible}
					{activePresenterOverlayTileId}
					{presenterOverlayTool}
					{presenterOverlayColor}
					{presenterOverlayStrokeWidth}
					presenterOverlayElementsByTile={presenterOverlayElementsByTile}
					onPresenterOverlayChange={(tileId, elements) => setPresenterOverlayElements(tileId, elements)}
					onPresenterOverlayActivate={(tileId) => activatePresenterOverlayTile(tileId)}
					heroIds={layoutResult.heroIds}
				/>
				{/if}
				{#if isDevBuild && showSpatialDebugOverlay && $isInCall}
					<!-- Developer instrument (dev builds only, §9.4): seats, transport and relay counters. -->
					<div class="spatial-debug-overlay" transition:fade={{ duration: 140 }}>
						<div class="spatial-debug-header">
							<span class="w-kicker">{$_('call_modal.dev_spatial_seats')}</span>
							<span>{$_('call_modal.dev_sources', { values: { count: $spatialSeatDebugState.entries.length } })}</span>
						</div>
						<div class="spatial-debug-map">
							<div class="spatial-debug-center" aria-hidden="true"></div>
							{#each $spatialSeatDebugState.entries as seat (seat.sourceId)}
								<div
									class="spatial-seat"
									class:share={seat.sourceType === 'share'}
									class:speaking={seat.isSpeaking}
									style={debugSeatStyle(seat.position)}
									title={$_('call_modal.dev_seat_title', { values: { name: seat.username, type: seat.sourceType, index: seat.seatIndex + 1, total: seat.slotCount } })}
								>
									{stampInitial(seat.username)}
								</div>
							{/each}
						</div>
						<div class="spatial-debug-list">
							{#each $spatialSeatDebugState.entries as seat (seat.sourceId)}
								<div class="spatial-debug-row">
									<span class="spatial-debug-type">{seat.sourceType}</span>
									<span>{seat.username}</span>
									<span>{$_('call_modal.dev_seat_of', { values: { index: seat.seatIndex + 1, total: seat.slotCount } })}</span>
								</div>
							{/each}
						</div>
						<dl class="spatial-debug-facts">
							<dt>{$_('call_modal.dev_transport')}</dt>
							<dd>{$callTransportState.activeTransport}{$callTransportState.isFallback ? ` (${$_('call_modal.dev_fallback')})` : ''}</dd>
							<dt>{$_('call_modal.dev_spatial')}</dt>
							<dd>{$spatialAudioRuntimeStatus.effectiveMode}, {$_('call_modal.dev_sources', { values: { count: $spatialAudioDiagnostics.totalSources } })}</dd>
							{#if stageRoute}
								<dt>{$_('call_modal.dev_route')}</dt>
								<dd>{$_(CALL_ROUTE_LABELS[stageRoute])}</dd>
							{/if}
							{#if relayAudioDiag}
								<dt>{$_('call_modal.dev_audio_relay')}</dt>
								<dd>{relayAudioDiag}</dd>
							{/if}
							{#if relayVideoDiag}
								<dt>{$_('call_modal.dev_video_relay')}</dt>
								<dd>{relayVideoDiag}</dd>
							{/if}
						</dl>
					</div>
				{/if}
			</div>

			<CallControls
				compact={compactDock}
				feedback={captureFeedback}
				isMuted={$isMuted}
				isDeafened={$isDeafened}
				isVideoOff={!cameraOn}
				isSharing={$isSharing}
				canScreenShare={canScreenShare()}
				{captureAvailable}
				{captureBusy}
				{presenterOverlayVisible}
				{presenterOverlayAvailable}
				{presenterOverlayCanUndo}
				{presenterOverlayCanRedo}
				{presenterOverlayTool}
				{presenterOverlayColor}
				{presenterOverlayStrokeWidth}
				onToggleMute={handleToggleMute}
				onToggleDeafen={handleToggleDeafen}
				onToggleVideo={handleToggleVideo}
				canTurnCamera={forFingers && $cameraFacing !== null && shownCall?.transport !== 'sfu'}
				listCameras={shownCall?.transport !== 'sfu'}
				onTurnCamera={() => void turnCamera()}
				onToggleScreenShare={handleToggleScreenShare}
				onTogglePresenterOverlay={togglePresenterOverlay}
				onCaptureToWhiteboard={handleCaptureToWhiteboard}
				onOpenWhiteboard={openWhiteboardFromCall}
				onEndCall={handleEndCall}
				callId={stageSession?.id ?? null}
				onPresenterOverlayToolChange={(tool) => (presenterOverlayTool = tool)}
				onPresenterOverlayColorChange={(color) => (presenterOverlayColor = color)}
				onPresenterOverlayStrokeWidthChange={(width) => (presenterOverlayStrokeWidth = width)}
				onPresenterOverlayUndo={undoPresenterOverlay}
				onPresenterOverlayRedo={redoPresenterOverlay}
				onPresenterOverlayClear={clearPresenterOverlay}
				devices={$callDevices.all}
				selectedAudioInputId={$callDevices.microphone}
				selectedAudioOutputId={$callDevices.speaker}
				selectedCameraId={$callDevices.camera}
				onOpenDevicePicker={() => void lookForCallDevices()}
				onSelectDevice={(kind, deviceId) => void pickCallDevice(kind, deviceId)}
			/>
		</section>
	</div>
{/if}

{#if $outgoingCall && !ownCallRuns}
	<OutgoingCallModal
		caller={$outgoingCall}
		picture={pictureOf($outgoingCall.targetUserId)}
		groupCallRingingTargets={$groupCallRingingTargets}
		onCancel={handleCancelOutgoing}
		onOpenRingingMenu={openRingingMenu}
	/>
{/if}

<ContextMenu
	open={ringingMenuOpen}
	x={ringingMenuX}
	y={ringingMenuY}
	items={ringingMenuItems}
	ariaLabel={$_('call_modal.ringing_actions')}
	headerLabel={ringingMenuTarget?.username || null}
	headerSubLabel={$_('call_modal.group_invite')}
	on:close={closeRingingMenu}
	on:select={closeRingingMenu}
/>
