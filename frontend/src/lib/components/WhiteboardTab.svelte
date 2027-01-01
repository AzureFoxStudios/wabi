<script lang="ts">
	import { _ } from '$lib/i18n';
	import { showToast } from '$lib/toast';
	import { onDestroy, onMount } from 'svelte';
	import { get } from 'svelte/store';
	import { channels, currentUser, users, serverMembers } from '$lib/socket';
	import { enterForBoard } from '$lib/channelStore';
	import { layoutStore } from '$lib/layoutStore';
	import {
		getChannelBoardId,
		type WhiteboardPresenceUser
	} from '$lib/whiteboard/boardTypes';
	import { boardFill, boardFlowRuns, boardRefused, createSyncSession, boardSyncError, boardSyncReady, emitFlowRun, roomOn, tryBoardAgain, type SyncSession } from '$lib/whiteboard/boardSync';
	import { boardStore, boardState, elements, isDirty, lookOnly, policy, selection } from '$lib/whiteboard/boardStore';
	import { generateElementId } from '$lib/whiteboard/elementTypes';
	import { isFlowNode, readFlowMap } from '$lib/whiteboard/flowMap';
	import { createFlowPlayer, type FlowPlayer } from '$lib/whiteboard/flowPlayer';
	import { accessibilityReducedMotion } from '$lib/accessibility';
	import { profileOsReducedMotion } from '$lib/profileAppearance';
	import { commitUnsentLayers, paintHeld } from '$lib/whiteboard/rasterLayers';
	import { limitRefusalText } from '$lib/limitRefusal';
	import { composerPostingBlocked } from './chat/composerPrivacy';
	import { boardRoleAllowsDrawing } from '$lib/whiteboard/boardRoleAccess';
	import { recognizeStrokes } from '$lib/whiteboard/mathRecognition';
	import {
		extractStrokeSelection,
		buildMathElementFromRecognition,
		type RecognitionDraft
	} from '$lib/whiteboard/recognitionUi';
	import type { StrokeElement } from '$lib/whiteboard/elementTypes';
	import { isTauriRuntime } from '$lib/tauri-platform';
	import { exportBoardAsBackup, exportBoardAsPng, onlySelected } from '$lib/whiteboard/export';
	import { BACKUP_BYTES, loadBackup, readBackup } from '$lib/whiteboard/boardBackup';
	import { MAX_WHITEBOARD_LAYERS } from '$lib/whiteboard/layers';
	import { fingersDraw, penSeen, setFingersDraw } from '$lib/whiteboard/boardHands';
	import { setSnapping, snapping } from '$lib/whiteboard/boardSnap';
	import type { MenuEntry } from './context-menu/ContextMenu.svelte';
	import { queueWhiteboardImport } from '$lib/whiteboard/whiteboardSurface';
	import { setWhiteboardPresence, clearWhiteboardPresence } from '$lib/presenceStore';
	import ProfileMedia from './ProfileMedia.svelte';
	import { mediaUrl } from '$lib/mediaUrl';
	import WhiteboardCanvas from './WhiteboardCanvas.svelte';
	import WhiteboardToolbar from './WhiteboardToolbar.svelte';
	import WhiteboardZoomBar from './WhiteboardZoomBar.svelte';
	import WhiteboardFlowBar from './WhiteboardFlowBar.svelte';
	import WhiteboardMathRecognize from './WhiteboardMathRecognize.svelte';
	import WhiteboardBoardSettings from './WhiteboardBoardSettings.svelte';
	import EmptyState from './ui/EmptyState.svelte';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';
	import Notice from './ui/Notice.svelte';
	import Select from './ui/Select.svelte';
	import Switch from './ui/Switch.svelte';

	export let channelId = '';

	type RemoteCursorEntry = {
		userId: string;
		username: string;
		color: string;
		x: number;
		y: number;
		lastSeenAt: number;
	};

	let presence: WhiteboardPresenceUser[] = [];
	let remoteCursors: RemoteCursorEntry[] = [];
	/** Who else moved on this board in the last minute, and when. No server says yet who has it open. */
	let active: WhiteboardPresenceUser[] = [];
	const movedAt = new Map<string, number>();
	const ACTIVE_MS = 60_000;
	let errorMessage = '';
	let exportBusy = false;
	let errorTimer: ReturnType<typeof setTimeout> | null = null;

	/** Show a transient error banner that auto-clears after a few seconds.
	 *  Identical messages inside the display window are swallowed. */
	let lastErrorMessage = '';
	function showTransientError(message: string): void {
		if (message === lastErrorMessage && errorMessage !== '') return;
		lastErrorMessage = message;
		errorMessage = message;
		if (errorTimer) clearTimeout(errorTimer);
		errorTimer = setTimeout(() => {
			errorMessage = '';
			errorTimer = null;
			lastErrorMessage = '';
		}, 6000);
	}
	let syncSession: SyncSession | null = null;
	let cursorCleanupTimer: ReturnType<typeof setInterval> | null = null;
	let syncReady = false;
	/** How many things this person and somebody else both changed while the connection was away. */
	let keptBoth = 0;
	/** How full, in percent, the board was when this person last closed the notice about it. */
	let fillSeen = 0;
	let mounted = false;
	let activeChannelId = '';
	let activeChannel: { id: string; name: string; type?: string } | null = null;
	let channelLabel = 'Whiteboard';
	let importInput: HTMLInputElement | null = null;
	let showGrid = true;
	let paperPattern: 'grid' | 'dots' | 'lines' | 'none' = 'grid';
	let paperColor = '';
	let paperSpacing = 24;
	let paperGuideColor = '#64748b';
	let paperGuideOpacity = 0.3;
	let boardShell: HTMLDivElement;
	let fullscreen = false;
	async function toggleFullscreen() {
		try { if (document.fullscreenElement === boardShell) await document.exitFullscreen(); else await boardShell.requestFullscreen(); }
		catch { showTransientError($_('wb.no_fullscreen')); }
	}

	let recognitionDraft: RecognitionDraft | null = null;
	let selectedForRecognition: StrokeElement[] | null = null;
	let boardSettingsOpen = false;

	const isDesktopClient = isTauriRuntime();

	/** Why the server does not open a board or does not take what is drawn, by its code. With those `FOR_GOOD` trying again changes nothing. */
	const WHY: Record<string, string> = {
		RESTRICTED: 'restricted', RULES_REQUIRED: 'rules', UNAUTHORIZED: 'no_access', ACCESS_DENIED: 'no_access',
		READ_ONLY: 'look_only', ANNOUNCEMENT_STAFF_ONLY: 'staff', ENCRYPTED_CONVERSATION: 'encrypted'
	};
	const FOR_GOOD = ['READ_ONLY', 'ANNOUNCEMENT_STAFF_ONLY'];
	$: why = (code: string) => limitRefusalText({ code }) ?? $_(`wb.why_${WHY[code] ?? 'failed'}`);

	$: desktopRequired = $boardSyncError === 'DESKTOP_REQUIRED';
	$: roleCanDraw = boardRoleAllowsDrawing($policy, $currentUser)
		&& !composerPostingBlocked($channels.find((channel) => channel.id === channelId)?.type, $currentUser?.highestRole);
	$: desktopToDraw = !isDesktopClient && $policy?.writeAccess === 'desktop';
	$: readOnly = !roleCanDraw || desktopToDraw || $boardSyncError === 'READ_ONLY';
	$: lookOnly.set(readOnly);
	/** The board says that it fills up twice: early, and shortly before the end. */
	$: almostFull = [95, 80].find((percent) => $boardFill * 100 >= percent) ?? 0;

	$: selectedStrokeCount = (() => {
		const sel = $selection;
		if (!sel || sel.size === 0) return 0;
		return extractStrokeSelection(get(boardStore)).length;
	})();

	$: boardId = channelId ? getChannelBoardId(channelId) : '';
	$: activeChannel = $channels.find((channel) => channel.id === channelId) || null;
	$: channelLabel = activeChannel?.type === 'dm' || activeChannel?.type === 'group'
		? activeChannel?.name || $_('wb.conversation_board')
		: activeChannel?.name
			? `#${activeChannel.name}`
			: channelId || 'Whiteboard';
	$: localUsername = $currentUser?.username || 'Guest';
	$: localUserColor = $currentUser?.color || '#6366f1';

	// Board policy can only be changed by the instance owner. The whiteboard has
	// no per-board owner id; `highestRole === 'owner'` is the app's owner signal
	// (server still enforces channel membership on every join/snapshot).
	// In a private chat nobody does: everybody in it may draw (the server says the same).
	$: canManageBoard = $currentUser?.highestRole === 'owner' && activeChannel?.type !== 'dm' && activeChannel?.type !== 'group';

	$: selfParticipant = ($currentUser
		? { userId: $currentUser.id, username: localUsername, color: localUserColor }
		: { userId: 'local-guest', username: localUsername, color: localUserColor }) as WhiteboardPresenceUser;
	$: boardParticipants = (() => {
		const seen = new Set<string>();
		const list: WhiteboardPresenceUser[] = [selfParticipant];
		// On a second device of theirs somebody is still the same person.
		seen.add(selfParticipant.userId).add(`user-${$currentUser?.dbUserId}`);
		for (const user of presence.length > 0 ? presence : active) {
			if (!seen.has(user.userId)) {
				list.push(user);
				seen.add(user.userId);
			}
		}
		return list;
	})();
	$: boardVisibleParticipants = boardParticipants.slice(0, 5);
	$: boardParticipantOverflow = Math.max(0, boardParticipants.length - 5);

	/** One run belongs to one visit to a board. */
	let player = newFlowPlayer('');
	$: flowOnBoard = $elements.some(isFlowNode);
	// What was played is gone, and everybody's app sees that for itself.
	$: if (!flowOnBoard && $player.shown) player.forget();
	// Somebody who may no longer draw runs nothing for the others.
	$: if (readOnly && $player.playing && !$player.by) player.pause();
	$: flowReady = flowOnBoard && readFlowMap($elements).links.length > 0;

	function newFlowPlayer(board: string): FlowPlayer {
		return createFlowPlayer({
			map: () => readFlowMap(get(elements)),
			id: generateElementId(),
			still: () => get(profileOsReducedMotion) || get(accessibilityReducedMotion),
			get send() {
				return board && !readOnly && get(boardSyncReady) && get(boardFlowRuns) ? (message: Parameters<typeof emitFlowRun>[1]) => emitFlowRun(board, message) : null;
			}
		});
	}

	function resetSessionState(): void {
		presence = [];
		remoteCursors = [];
		active = [];
		movedAt.clear();
		syncReady = false;
		keptBoth = 0;
		fillSeen = 0;
		errorMessage = '';
		backupNotice = null;
	}

	function destroySyncSession(): void {
		if (activeChannelId) clearWhiteboardPresence(activeChannelId);
		// While the board can still be told that it stands still now.
		player.destroy();
		if (syncSession) {
			syncSession.destroy();
			syncSession = null;
		}
		activeChannelId = '';
		resetSessionState();
	}

	function ensureCursorCleanupTimer(): void {
		if (cursorCleanupTimer) return;
		cursorCleanupTimer = setInterval(() => {
			const now = Date.now(), here = active.filter(({ userId }) => now - movedAt.get(userId)! < ACTIVE_MS);
			remoteCursors = remoteCursors.filter((cursor) => cursor.lastSeenAt >= now - 2500);
			if (here.length < active.length) active = here;
		}, 800);
	}

	function syncChannelSession(nextChannelId: string): void {
		if (!mounted || activeChannelId === nextChannelId) return;

		destroySyncSession();
		boardStore.reset();

		if (!nextChannelId) {
			errorMessage = $_('wb.no_channel');
			return;
		}

		activeChannelId = nextChannelId;
		player = newFlowPlayer(getChannelBoardId(nextChannelId));
		// The board waits for a join that is under way (boardSocket.ts).
		void enterForBoard(nextChannelId);
		syncSession = createSyncSession(nextChannelId, {
			onRemotePatch(payload) {
				player.receive(payload.patch);
			},
			onReady() {
				syncReady = true;
				errorMessage = '';
			},
			onKeptBoth(count) {
				keptBoth = count;
			},
			onRemoteCursor(payload) {
				const cursor = payload.cursor as { x?: number; y?: number; username?: string; color?: string } | null;
				if (!cursor || typeof cursor.x !== 'number' || typeof cursor.y !== 'number') return;
				const existing = remoteCursors.find((item) => item.userId === payload.userId);
				const entry: RemoteCursorEntry = {
					userId: payload.userId,
					username: cursor.username || existing?.username || payload.userId,
					color: cursor.color || existing?.color || '#6366f1',
					x: cursor.x,
					y: cursor.y,
					lastSeenAt: Date.now()
				};
				const next = remoteCursors.filter((item) => item.userId !== payload.userId);
				remoteCursors = [...next, entry];
				movedAt.set(entry.userId, entry.lastSeenAt);
				if (!active.some(({ userId, username, color }) => userId === entry.userId && username === entry.username && color === entry.color)) {
					active = [...active.filter(({ userId }) => userId !== entry.userId), entry];
				}
			},
			onPresence(payload) {
				presence = payload.users || [];
				setWhiteboardPresence(activeChannelId, presence);
				const activeIds = new Set(presence.map((user) => user.userId));
				remoteCursors = remoteCursors.filter((cursor) => activeIds.has(cursor.userId));
				if (!syncReady) {
					syncReady = true;
				}
				errorMessage = '';
			}
		});
	}

	/** What a backup or a picture did, until it is closed, or the next one. `busy`: what it is doing. `loaded`: a backup was loaded into the board. */
	let backupNotice: { tone: 'info' | 'warn'; title: string; text?: string; busy?: boolean; loaded?: boolean } | null = null;
	let backupInput: HTMLInputElement;

	/** One at a time, and in words when it goes wrong. `words` names the board when it is not the one on screen by then. */
	async function withFile(run: (words: (key: string, values?: Record<string, number>) => string) => Promise<void>, failed: string): Promise<void> {
		if (exportBusy) return;
		const board = boardId, name = channelLabel;
		const here = () => mounted && board === boardId;
		const words = (key: string, values?: Record<string, number>) => `${here() ? '' : `${name}: `}${$_(key, { values })}`;
		exportBusy = true;
		errorMessage = '';
		backupNotice = null;
		try {
			await run(words);
		} catch (error) {
			console.warn('[Whiteboard]', error);
			if (here()) showTransientError(words(failed));
			else tellAnywhere(words(failed));
		} finally {
			exportBusy = false;
			doneWith();
			if (!mounted && backupNotice) tellAnywhere([backupNotice.title, backupNotice.text].filter(Boolean).join('. '));
		}
	}

	/** Also for somebody who left the board: this whole tab may be gone, and another board clears what is said on it. */
	const tellAnywhere = (message: string) => showToast(message, 'warning', 10_000);

	function doneWith(): void {
		if (backupNotice?.busy) backupNotice = null;
	}

	/** On a slow line pictures take minutes. */
	const progress = (label: string, board = boardId) => (done: number, all: number) => {
		if (all && board === boardId) backupNotice = { tone: 'info', title: $_(label), text: $_('wb.pictures_done', { values: { done, all } }), busy: true };
	};

	/** What was saved lacks something. `early`: the board had not arrived when it was asked for. */
	const lacks = (early: boolean, missing: number, title: () => string, text: string): typeof backupNotice =>
		early ? { tone: 'warn', title: $_('wb.save_early'), text: $_('wb.save_early_text') } : missing ? { tone: 'warn', title: title(), text: $_(text) } : null;

	const savePicture = (part = false) => withFile(async (words) => {
		const early = !syncReady;
		const from = boardStore.getDocument(), board = part ? onlySelected(from, $selection) : from, behind = getComputedStyle(boardShell).backgroundColor;
		if (!board) return showTransientError($_('wb.selection_unseen'));
		const missing = await exportBoardAsPng(board, paperColor || board.canvasBgColor || (/, 0\)$/.test(behind) ? '#ffffff' : behind), progress('wb.picture_making'));
		if (missing === null) return tellAnywhere(words('wb.picture_left'));
		backupNotice = lacks(early, missing, () => words('wb.picture_lacks', { count: missing }), 'wb.picture_lacks_text');
	}, 'wb.picture_failed');

	const saveBackup = () => withFile(async (words) => {
		const early = !syncReady, { missing, large } = await exportBoardAsBackup(boardStore.getDocument(), progress('wb.backup_making'));
		backupNotice = lacks(early, missing, () => words('wb.backup_lacks', { count: missing }), large ? 'wb.backup_lacks_large' : 'wb.backup_lacks_text');
	}, 'wb.backup_failed');

	function handleBackupChange(event: Event): void {
		const input = event.currentTarget as HTMLInputElement, [file] = input.files ?? [];
		input.value = '';
		// Another board can be open by the time the file is read.
		const into = boardId;
		if (file) void withFile(async (words) => {
			if (file.size > BACKUP_BYTES) return showTransientError($_('wb.backup_large'));
			const backup = readBackup(await file.text());
			if (into !== boardId) return tellAnywhere(words('wb.backup_left'));
			if (!backup) return showTransientError($_('wb.no_backup'));
			const loaded = await loadBackup(backup, into, { may: () => into === boardId && syncReady && !readOnly, room: () => roomOn(into), progress: progress('wb.backup_loading') });
			if (loaded === 'full') return showTransientError($_('wb.backup_full'));
			if (!loaded) return tellAnywhere(words('wb.backup_left'));
			const { added, missing, kept, held, crowded, unread } = loaded, lost = missing + crowded + unread;
			const more = [
				kept && $_('wb.backup_kept', { values: { count: kept } }),
				held && $_('wb.backup_held'),
				crowded && $_('wb.backup_crowded', { values: { count: crowded, most: MAX_WHITEBOARD_LAYERS } }),
				missing && $_('wb.backup_missing', { values: { count: missing } }),
				unread && $_('wb.backup_unread', { values: { count: unread } })
			].filter(Boolean).join(' ');
			backupNotice = { loaded: true, tone: lost ? 'warn' : 'info', title: added ? $_('wb.backup_loaded', { values: { count: added } }) : $_(more ? 'wb.backup_none' : 'wb.backup_nothing'), text: more || (added ? $_('wb.backup_loaded_text') : undefined) };
		}, 'wb.backup_not_loaded');
	}

	// On a slow line a board takes minutes to arrive. Until then a file of it would be empty, and look like a backup.
	$: nothingYet = !syncReady && $elements.length === 0 && !$isDirty;
	$: fileItems = [
		{ id: 'picture', label: $_('wb.save_picture'), icon: 'image', disabled: nothingYet, onSelect: () => savePicture() },
		{ id: 'part', label: $_('wb.save_selection'), icon: 'pointer', disabled: $selection.size === 0, onSelect: () => savePicture(true) },
		{ id: 'backup', label: $_('wb.save_backup'), icon: 'box', disabled: nothingYet, onSelect: saveBackup },
		{ id: 'line', label: '', type: 'separator' },
		{ id: 'load', label: $_('wb.load_backup'), icon: 'upload', disabled: readOnly || !syncReady, onSelect: () => backupInput.click() }
	] as MenuEntry[];

	function triggerImportPicker(): void {
		importInput?.click();
	}

	function queueImportedFiles(fileList: FileList | File[]): void {
		if (!channelId) {
			errorMessage = $_('wb.no_channel');
			return;
		}
		const imageFiles = Array.from(fileList).filter((file) => file.type.startsWith('image/'));
		if (imageFiles.length === 0) {
			errorMessage = $_('wb.only_pictures');
			return;
		}
		errorMessage = '';
		for (const file of imageFiles) {
			queueWhiteboardImport(channelId, file, 'capture');
		}
	}

	function handleImportChange(event: Event): void {
		const input = event.currentTarget as HTMLInputElement | null;
		if (!input?.files?.length) return;
		queueImportedFiles(input.files);
		input.value = '';
	}

	function handleRecognizeMath(): void {
		const strokes = extractStrokeSelection(get(boardStore));
		if (strokes.length === 0) return;
		const result = recognizeStrokes(strokes.map((s) => ({ points: s.points })));
		selectedForRecognition = strokes;
		recognitionDraft = { latex: result.latex, confidence: result.confidence, partial: result.partial };
	}

	function clearRecognition(): void {
		recognitionDraft = null;
		selectedForRecognition = null;
	}

	function handleAcceptRecognition(editedLatex: string): void {
		const strokes = selectedForRecognition;
		const trimmed = editedLatex.trim();
		if (strokes && strokes.length > 0 && trimmed) {
			boardStore.asOneStep(() => {
				boardStore.deleteElements(strokes.map((s) => s.id));
				boardStore.addElement(buildMathElementFromRecognition(strokes, trimmed));
			});
		}
		clearRecognition();
	}

	onMount(() => {
		mounted = true;
		ensureCursorCleanupTimer();
		syncChannelSession(channelId);
	});

	$: if (mounted) {
		syncChannelSession(channelId);
	}

	onDestroy(() => {
		mounted = false;
		destroySyncSession();
		lookOnly.set(false);
		if (cursorCleanupTimer) {
			clearInterval(cursorCleanupTimer);
			cursorCleanupTimer = null;
		}
		boardStore.reset();
	});

	$: paperColors = [
		{ value: '', label: $_('wb.board_default') },
		{ value: '#ffffff', label: $_('wb.color_white') },
		{ value: '#e5e7eb', label: $_('wb.color_gray') },
		{ value: '#172326', label: $_('wb.color_dark') },
		{ value: '#fff8e7', label: $_('wb.color_cream') },
		{ value: '#fce7f3', label: $_('wb.color_blush') }
	];
	$: paperPatterns = ['grid', 'dots', 'lines', 'none'].map((value) => ({ value, label: $_(`wb.pattern_${value}`) }));

	function dismissError(): void {
		errorMessage = '';
		if (errorTimer) {
			clearTimeout(errorTimer);
			errorTimer = null;
		}
	}
</script>

<svelte:document on:fullscreenchange={() => fullscreen = document.fullscreenElement === boardShell} />
<div class="whiteboard-shell" bind:this={boardShell}>
	<input
		bind:this={importInput}
		class="whiteboard-hidden-input"
		type="file"
		accept="image/*"
		multiple
		onchange={handleImportChange}
	/>
	<input bind:this={backupInput} hidden type="file" accept=".json,application/json" data-wb-action="backup-file" onchange={handleBackupChange} />
	<div class="wb-bar">
		<div class="wb-bar__who">
			{#if fullscreen}<strong>{channelLabel}</strong>{/if}
			<span class="wb-people" role="group" aria-label={$_('wb.people_on_board')}>
				{#each boardVisibleParticipants as person (person.userId)}
					<span class="wb-person" style:--person={person.color || null} title={person.username}>{#if person.userId === $currentUser?.id && $currentUser?.profilePicture}<ProfileMedia src={mediaUrl($currentUser.profilePicture)} decorative style="width:100%;height:100%;object-fit:cover;display:block" />{:else}{@const profile = [...$users, ...$serverMembers].find(user => user.id === person.userId || `user-${user.dbUserId}` === person.userId)}{#if profile?.profilePicture}<ProfileMedia src={mediaUrl(profile.profilePicture)} decorative style="width:100%;height:100%;object-fit:cover;display:block" />{:else}{person.username.charAt(0).toUpperCase()}{/if}{/if}</span>
				{/each}
				{#if boardParticipantOverflow > 0}<span class="wb-person wb-person--more">+{boardParticipantOverflow}</span>{/if}
			</span>
			{#if !syncReady && !$boardSyncError}
				<span role="status">{$_('wb.joining')}</span>
			{:else if boardParticipants.length > 1}
				<span>{$_('wb.active_count', { values: { count: boardParticipants.length } })}</span>
			{/if}
		</div>
		<div class="wb-bar__actions">
			{#if channelId && !desktopRequired}
				<!-- The panel is beside the board, and a full screen shows nothing but the board. -->
				{#if !fullscreen}<button type="button" class="w-ibtn" data-wb-action="layers" onclick={() => layoutStore.openRightPanel('whiteboard-layers')} aria-label={$_('wb.layers_label')} title={$_('wb.layers_label')}><Icon name="layers" size={18} /></button>{/if}
				<button type="button" class="w-ibtn" data-wb-action="add-images" disabled={readOnly} onclick={triggerImportPicker} aria-label={$_('wb.add_images')} title={$_('wb.add_images')}><Icon name="image" size={18} /></button>
				<Menu items={fileItems} label={$_('wb.save_as')} class="w-btn w-btn--quiet" align="end" disabled={exportBusy} data-wb-action="files"><Icon name="download" size={16} /><span>{$_('wb.save_as')}</span></Menu>
			{/if}
			<details class="wb-paper">
				<summary class="w-btn w-btn--quiet" aria-label={$_('wb.paper')} title={$_('wb.paper')}><Icon name="note" size={16} /><span>{$_('wb.paper')}</span></summary>
				<div class="wb-paper__sheet">
					<div class="w-kicker">{$_('wb.paper_hint')}</div>
					<div class="wb-paper__row"><span>{$_('wb.background')}</span><Select ariaLabel={$_('wb.paper_background')} options={paperColors} placeholder={paperColor} align="end" bind:value={paperColor} /></div>
					<label class="wb-paper__row"><span>{$_('wb.custom_background')}</span><input type="color" aria-label={$_('wb.custom_paper_color')} value={paperColor || '#ffffff'} oninput={(event) => (paperColor = event.currentTarget.value)} /></label>
					<div class="wb-paper__row"><span>{$_('wb.pattern')}</span><Select ariaLabel={$_('wb.paper_pattern')} options={paperPatterns} align="end" value={paperPattern} onchange={(value) => (paperPattern = value as typeof paperPattern)} /></div>
					{#if paperPattern !== 'none'}
						<label class="wb-paper__slider"><span>{$_('wb.guide_spacing', { values: { px: paperSpacing } })}</span><input class="w-range" aria-label={$_('wb.guide_spacing_aria')} type="range" min="8" max="120" step="4" style="--w-range-fill: {((paperSpacing - 8) / 112) * 100}%" bind:value={paperSpacing} /></label>
						<label class="wb-paper__slider"><span>{$_('wb.guide_opacity', { values: { pct: Math.round(paperGuideOpacity * 100) } })}</span><input class="w-range" aria-label={$_('wb.guide_opacity_aria')} type="range" min="0" max="1" step="0.05" style="--w-range-fill: {paperGuideOpacity * 100}%" bind:value={paperGuideOpacity} /></label>
						<label class="wb-paper__row"><span>{$_('wb.guide_color')}</span><input aria-label={$_('wb.guide_color')} type="color" bind:value={paperGuideColor} /></label>
					{/if}
					{#if !readOnly}
						<div class="wb-paper__row" title={$_('wb.snap_tip')}><label for="wb-snap">{$_('wb.snap')}</label><Switch id="wb-snap" label={$_('wb.snap')} checked={$snapping} onchange={setSnapping} /></div>
						{#if $penSeen || $fingersDraw}<div class="wb-paper__row"><label for="wb-fingers">{$_('wb.fingers_draw')}</label><Switch id="wb-fingers" label={$_('wb.fingers_draw')} checked={$fingersDraw} onchange={setFingersDraw} /></div>{/if}
					{/if}
					{#if !readOnly && channelId && !desktopRequired}
						<div class="w-kicker">{$_('wb.canvas_bg_everyone')}</div>
						<div class="wb-paper__row">
							<span>{$_('wb.canvas_bg')}</span>
							<span class="wb-paper__pair">
								{#if $boardState.canvasBgColor}<button type="button" class="w-ibtn w-ibtn--sm" title={$_('wb.clear_bg')} aria-label={$_('wb.clear_bg')} onclick={() => boardStore.setCanvasBgColor(undefined)}><Icon name="x" size={16} /></button>{/if}
								<input type="color" aria-label={$_('wb.canvas_bg_color')} value={$boardState.canvasBgColor || '#ffffff'} oninput={(event) => boardStore.setCanvasBgColor(event.currentTarget.value)} />
							</span>
						</div>
					{/if}
				</div>
			</details>
			<button type="button" class="w-ibtn" onclick={toggleFullscreen} aria-pressed={fullscreen} aria-label={fullscreen ? $_('wb.exit_fullscreen') : $_('wb.fullscreen')} title={fullscreen ? $_('wb.exit_fullscreen') : $_('wb.fullscreen')}><Icon name={fullscreen ? 'collapse' : 'expand'} size={18} /></button>
			{#if canManageBoard}
				<button type="button" class="w-ibtn" onclick={() => (boardSettingsOpen = !boardSettingsOpen)} aria-label={$_('wb.board_settings')} aria-expanded={boardSettingsOpen} aria-haspopup="dialog" title={$_('wb.board_settings')}><Icon name="gear" size={18} /></button>
			{/if}
		</div>
	</div>

	{#if channelId}
		{#if desktopRequired}
			<div class="wb-state" role="status">
				<EmptyState icon="lock" title={$_('wb.desktop_only_title')} text={$_('wb.desktop_only_text')} />
				<p>{$_('wb.desktop_only_note')}</p>
			</div>
		{:else}
			<div class="whiteboard-stage" class:has-flow={flowOnBoard}>
				{#snippet aboutFile({ busy, loaded: _loaded, ...notice }: NonNullable<typeof backupNotice>)}
					<div class="wb-notice wb-notice--drawing"><Notice {...notice} ondismiss={busy ? undefined : () => (backupNotice = null)} dismissLabel={$_('common.dismiss')} /></div>
				{/snippet}
				{#if errorMessage}
					<div class="wb-notice"><Notice title={errorMessage} ondismiss={dismissError} dismissLabel={$_('wb.dismiss_error')} /></div>
				{:else if backupNotice && !backupNotice.loaded}
					{@render aboutFile(backupNotice)}
				{:else if $boardRefused}
					<div class="wb-notice wb-notice--drawing"><Notice title={$_('wb.not_saved')} text={$_('wb.not_saved_text', { values: { why: why($boardRefused) } })} onretry={FOR_GOOD.includes($boardRefused) ? saveBackup : () => tryBoardAgain(boardId)} retryLabel={FOR_GOOD.includes($boardRefused) ? $_('wb.save_copy') : $_('common.retry')} /></div>
				{:else if $boardFill > 1 && $isDirty}
					<div class="wb-notice wb-notice--drawing"><Notice title={$_('wb.full')} text={$_('wb.full_text')} onretry={saveBackup} retryLabel={$_('wb.save_copy')} /></div>
				{:else if $boardSyncError && $boardSyncError !== 'READ_ONLY'}
					{#if $boardSyncReady}
						<div class="wb-notice"><Notice title={why($boardSyncError)} ondismiss={() => boardSyncError.set(null)} dismissLabel={$_('common.dismiss')} /></div>
					{:else}
						<div class="wb-notice"><Notice title={$_('wb.not_opened')} text={why($boardSyncError)} onretry={async () => { await enterForBoard(channelId); tryBoardAgain(boardId); }} retryLabel={$_('common.retry')} /></div>
					{/if}
				{:else if readOnly}
					<div class="wb-notice"><Notice tone="info" icon="lock" title={desktopToDraw ? $_('wb.view_only') : $_('wb.why_look_only')} /></div>
				{:else if syncReady && !$boardSyncReady}
					<div class="wb-notice wb-notice--drawing"><Notice tone="warn" title={$_('wb.away')} text={$_('wb.away_text')} /></div>
				{:else if $paintHeld.includes(boardId) && typeof $currentUser?.dbUserId === 'number'}
					<div class="wb-notice wb-notice--drawing"><Notice tone="warn" title={$_('wb.paint_held')} text={$_('wb.paint_held_text')} onretry={() => void commitUnsentLayers(boardId)} retryLabel={$_('common.retry')} /></div>
				{:else if backupNotice}
					<!-- What was loaded never hides that something is not saved. -->
					{@render aboutFile(backupNotice)}
				{:else if keptBoth > 0}
					<div class="wb-notice wb-notice--drawing"><Notice tone="info" title={$_('wb.kept_both')} text={$_('wb.kept_both_text', { values: { count: keptBoth } })} ondismiss={() => (keptBoth = 0)} dismissLabel={$_('common.dismiss')} /></div>
				{:else if almostFull > fillSeen}
					<div class="wb-notice wb-notice--drawing"><Notice tone="warn" title={$_('wb.almost_full', { values: { percent: almostFull } })} text={$_('wb.almost_full_text')} ondismiss={() => (fillSeen = almostFull)} dismissLabel={$_('common.dismiss')} /></div>
				{/if}
				<WhiteboardCanvas
					{remoteCursors}
					{boardId}
					{channelId}
					username={localUsername}
					userColor={localUserColor}
					{syncReady}
					showGrid={paperPattern !== 'none'} {paperPattern} {paperColor} {paperSpacing} {paperGuideColor} {paperGuideOpacity}
					{readOnly}
					flow={$player}
				/>
				<WhiteboardZoomBar />
				<WhiteboardToolbar {boardId} {readOnly} />
				<!-- Over the board: in the bar it would push the board away under the finger that selects. -->
				{#if selectedStrokeCount > 0 && !readOnly}
					<button type="button" class="w-btn wb-recognize" data-wb-action="recognize" title={$_('wb.recognize_math_tip')} onclick={handleRecognizeMath}>{$_('wb.recognize_math')}</button>
				{/if}
				{#if flowOnBoard}<WhiteboardFlowBar {player} {readOnly} ready={flowReady} alone={!($boardSyncReady && $boardFlowRuns)} />{/if}
			</div>
		{/if}
	{:else}
		<div class="wb-state"><EmptyState icon="whiteboard" title={$_('wb.no_channel_title')} text={$_('wb.no_channel_desc')} /></div>
	{/if}

	{#if recognitionDraft}
		<WhiteboardMathRecognize
			latex={recognitionDraft.latex}
			confidence={recognitionDraft.confidence}
			partial={recognitionDraft.partial}
			onAccept={handleAcceptRecognition}
			onDismiss={clearRecognition}
		/>
	{/if}

	<WhiteboardBoardSettings open={boardSettingsOpen} onClose={() => (boardSettingsOpen = false)} />
</div>

<style>
	.whiteboard-shell {
		container: wb / inline-size;
		position: relative;
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		background: var(--w-bg);
	}
	.whiteboard-shell:fullscreen {
		width: 100vw;
		height: 100vh;
	}
	.whiteboard-hidden-input {
		display: none;
	}

	/* ---------- the strip above the board ---------- */
	.wb-bar,
	.wb-bar__who,
	.wb-bar__actions {
		display: flex;
		align-items: center;
	}
	.wb-bar {
		position: relative;
		z-index: 30;
		flex: none;
		justify-content: space-between;
		gap: 12px;
		min-height: 44px;
		padding-inline: var(--w-gutter) 12px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.wb-bar__who {
		gap: 10px;
		min-width: 0;
		overflow: hidden;
		color: var(--w-mute);
		font: var(--w-t-small);
		white-space: nowrap;
	}
	.wb-bar__who strong {
		color: var(--w-text);
		font: var(--w-t-label);
	}
	.wb-bar__actions {
		flex: none;
		gap: 2px;
	}
	.wb-people {
		display: inline-flex;
	}
	.wb-person {
		display: grid;
		place-items: center;
		width: 24px;
		height: 24px;
		overflow: hidden;
		border-radius: var(--w-avr);
		background: color-mix(in srgb, var(--person, var(--w-accent)) 40%, var(--w-bg));
		box-shadow: 0 0 0 2px var(--w-bg);
		color: var(--w-text);
		font: var(--w-t-micro);
	}
	.wb-person + .wb-person {
		margin-inline-start: -4px;
	}
	.wb-person--more {
		background: var(--w-raise);
		color: var(--w-mute);
	}

	/* ---------- paper ---------- */
	.wb-paper {
		position: relative;
	}
	.wb-paper summary {
		list-style: none;
	}
	.wb-paper summary::-webkit-details-marker {
		display: none;
	}
	.wb-paper__sheet {
		position: absolute;
		inset-block-start: calc(100% + 6px);
		inset-inline-end: 0;
		display: grid;
		gap: 10px;
		box-sizing: border-box;
		width: min(300px, 86cqi);
		max-height: 70vh;
		padding: 14px;
		overflow: auto;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg);
		box-shadow: var(--w-shadow);
	}
	.wb-paper__sheet .w-kicker:not(:first-child) {
		margin-top: 4px;
		padding-top: 12px;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.wb-paper__row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		min-height: 32px;
	}
	.wb-paper__slider {
		display: grid;
		gap: 4px;
	}
	.wb-paper__pair {
		display: inline-flex;
		align-items: center;
		gap: 4px;
	}
	.wb-paper input[type='color'] {
		width: 40px;
		height: 24px;
		padding: 2px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-sm);
		background: none;
		cursor: pointer;
	}

	/* ---------- the board ---------- */
	.whiteboard-stage {
		position: relative;
		display: flex;
		flex: 1;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
		overflow: hidden;
	}
	.wb-notice {
		position: absolute;
		inset-block-start: 12px;
		inset-inline: 64px 12px;
		z-index: 32;
		display: grid;
		justify-items: center;
		pointer-events: none;
	}
	/* Said while somebody draws: it leaves the tool's options and the zoom free. */
	.wb-notice--drawing {
		inset-block: auto 64px;
	}
	.has-flow .wb-notice--drawing {
		inset-block-end: 120px;
	}
	.wb-notice > :global(*) {
		background-color: var(--w-bg);
		pointer-events: auto;
	}
	.wb-recognize {
		position: absolute;
		inset-block-start: 12px;
		inset-inline-end: 12px;
		z-index: 20;
	}
	/* The board under it has a colour of its own, also when the pointer is on it. */
	.whiteboard-stage .wb-recognize {
		background-color: var(--w-bg);
	}
	/* Under what is said there. */
	.wb-notice ~ .wb-recognize {
		inset-block-start: 132px;
	}
	.wb-state {
		padding: 32px 20px;
	}
	.wb-state p {
		margin: 12px 0 0;
		color: var(--w-faint);
		font: var(--w-t-small);
	}

	@container wb (max-width: 680px) {
		.wb-bar__actions .w-btn--quiet span {
			display: none;
		}
	}
	@container wb (max-width: 560px) {
		.wb-bar__who {
			flex: 1 1 0;
		}
		/* Under the whole bar: under its button it would reach over the edge. */
		.wb-paper {
			position: static;
		}
		.wb-paper__sheet {
			inset-inline-end: 12px;
		}
		.wb-bar__actions {
			flex: 0 1 auto;
			flex-wrap: wrap;
			justify-content: flex-end;
		}
		.wb-notice {
			inset-inline: 12px;
		}
		.wb-notice--drawing {
			inset-block: 12px auto;
		}
		.has-flow .wb-notice {
			inset-block: 70px auto;
		}
		.wb-recognize {
			inset-inline: 12px auto;
			min-height: 44px;
		}
		.has-flow .wb-recognize {
			inset-block-start: 70px;
		}
		.has-flow .wb-notice ~ .wb-recognize {
			inset-block-start: 190px;
		}
	}
</style>
