<script context="module" lang="ts">
	let trayCounter = 0;
</script>

<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onDestroy, tick } from 'svelte';
	import { layoutStore, NOTES_DM_ID } from '$lib/layoutStore';
	import {
		pinnedDmChannelId,
		pinnedDmOtherUser,
		selectedDmChannelId,
		dmOtherUser
	} from '$lib/layoutStoreStates';
	import { channelMessages, channels, currentUser, sendMessage, joinChannel, type Message, type User } from '$lib/socket';
	import { isOwnMessage as isOwnAccountMessage } from '$lib/userLookupStore';
	import { filterOutgoing } from '$lib/outgoingFilter';
	import { cachedE2eeStatus, refreshE2eeStatus } from '$lib/dm/dmE2eeState';
	import { inFewWords } from '$lib/inFewWords';
	import type { E2eeRoomStatus } from '$lib/e2ee';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import PrivacyBadge from './PrivacyBadge.svelte';
	import QuickScratchpad from './QuickScratchpad.svelte';
	import { openNotesSurface } from '$lib/notesWorkspace';
	import { floatScratchpad, scratchpadOut, stowScratchpad } from '$lib/scratchpadPanel';

	/*
	 * The Scratchpad tray (design contract §7.21, §8.4): the companion's 80px footer band, on the
	 * same footer rule as the sidebar foot, the composer and the rail's "Add panels". Collapsed it
	 * names the scratchpad and where it is kept; expanded it grows upward (280px by default) with
	 * the editor above the band, so the chevron never moves. The top edge is a keyboard separator.
	 * A conversation pinned to the tray (or the one open in the DMs companion) gets its own view.
	 */

	let scratchpad: { openFull: () => void } | undefined;

	export let parentHeight = 600;

	const TRAY_MIN_HEIGHT = 200;
	const TRAY_DEFAULT_HEIGHT = 280;
	const TRAY_MAX_RATIO = 0.6;
	const TRAY_COLLAPSE_THRESHOLD = 150;
	const TRAY_STEP = 16;
	const TRAY_STEP_LARGE = 64;

	type TrayView = 'notes' | 'dm';

	const trayId = `scratchpad-tray-${++trayCounter}`;
	let trayHeight = TRAY_DEFAULT_HEIGHT;
	let collapsed = true;
	let isResizing = false;
	let resizeStartY = 0;
	let resizeStartHeight = TRAY_DEFAULT_HEIGHT;
	let activeView: TrayView = 'notes';
	let scratchStatus = '';
	let toggleButton: HTMLButtonElement | null = null;

	// The editor mounts the first time the Scratchpad view is opened, not with the panel: opening it
	// finds or creates the "Scratchpad" note, which must never happen without the person asking.
	// Until then the band states where the scratchpad lives; once it exists the band shows its real
	// save state, collapsed or not.
	$: savedHere = $_('locality.saved_on_device');
	$: failedStates = [$_('qsp.failed'), $_('qsp.conflict'), $_('server_health.not_available')];
	let scratchpadOpened = false;
	$: if (!collapsed && !showingDm && !$scratchpadOut) scratchpadOpened = true;
	// Out as a panel of its own, it is not here too (one copy of a note's editor at a time).
	$: if ($scratchpadOut) {
		scratchpadOpened = false;
		if (!showingDm) collapsed = true;
	}
	$: padElsewhere = $scratchpadOut && !showingDm;
	$: bandStatus = $scratchpadOut ? $_('qrp.pad_out') : scratchpadOpened ? scratchStatus || savedHere : savedHere;
	// Autosave flips between "Saving…" and "Saved" as someone types: only a failure is announced,
	// and only while collapsed (expanded, the editor's own notice is the alert).
	$: bandAlert = collapsed && failedStates.includes(scratchStatus) ? $_('qrp.alert', { values: { status: scratchStatus } }) : '';

	$: maxHeight = Math.max(TRAY_MIN_HEIGHT, Math.floor(parentHeight * TRAY_MAX_RATIO));
	$: shownHeight = Math.max(TRAY_MIN_HEIGHT, Math.min(maxHeight, trayHeight));

	// --- Compact DM slot: prefer pinned aux, else active right-panel DM ---
	// Never bind NOTES_DM_ID (__keep_notes__) — openNotes() would hijack this slot.
	$: rawDmId = $pinnedDmChannelId || $selectedDmChannelId;
	$: microDmChannelId = rawDmId && rawDmId !== NOTES_DM_ID ? rawDmId : null;
	$: microDmOther = (
		$pinnedDmChannelId
			? $pinnedDmOtherUser
			: $selectedDmChannelId && $selectedDmChannelId !== NOTES_DM_ID
				? $dmOtherUser
				: null
	) as User | null;
	$: microDmMessages = (microDmChannelId ? $channelMessages[microDmChannelId] || [] : []) as Message[];
	$: recentDmMessages = microDmMessages.slice(-8);
	$: dmLabel = microDmOther?.username || (microDmChannelId ? $_('chat.dm.badge') : null);
	$: hasDm = Boolean(microDmChannelId && microDmOther);
	// The conversation view exists only while there is a conversation to show.
	$: if (!hasDm && activeView === 'dm') activeView = 'notes';
	$: showingDm = activeView === 'dm' && hasDm;
	$: viewOptions = [
		{ value: 'notes' as const, label: $_('shell.scratchpad') },
		{ value: 'dm' as const, label: dmLabel ?? $_('notif.conversation') }
	];

	let dmDraft = '';
	let dmListEl: HTMLDivElement | null = null;

	// Who can read this conversation, and whether it can take a message now: the same rules as the
	// DMs companion's composer (DMMessageView), from the room's own E2EE status. Until that status
	// is known the state is Checking and sending waits (fail closed).
	let dmPolicy: E2eeRoomStatus | null = null;
	let dmPolicyFor: string | null = null;
	// Asked again each time the conversation view opens, so a room that became ready is not held.
	$: if (collapsed || !showingDm) dmPolicyFor = null;
	$: if (showingDm && !collapsed && microDmChannelId && dmPolicyFor !== microDmChannelId) void loadDmPolicy(microDmChannelId);
	$: microDmChannelType = (microDmChannelId ? $channels.find((channel) => channel.id === microDmChannelId)?.type : null) || 'dm';
	$: dmCanSend = Boolean(
		dmPolicy && !dmPolicy.pendingDefault && !dmPolicy.needsRekey && (!dmPolicy.serverReadableSelected || dmPolicy.serverReadableAllowedByMe)
	);

	async function loadDmPolicy(channelId: string): Promise<void> {
		dmPolicyFor = channelId;
		dmPolicy = cachedE2eeStatus(channelId);
		try {
			const status = await refreshE2eeStatus(channelId);
			if (dmPolicyFor === channelId) dmPolicy = status;
		} catch (error) {
			console.warn('[scratchpad] conversation status unavailable', error);
		}
	}

	async function scrollDmToBottom(): Promise<void> {
		await tick();
		if (dmListEl) dmListEl.scrollTop = dmListEl.scrollHeight;
	}

	$: if (showingDm && !collapsed && recentDmMessages.length) {
		void scrollDmToBottom();
	}

	let dmSendError = '';

	async function sendMicroDm(): Promise<void> {
		const typed = dmDraft.trim();
		const channelId = microDmChannelId;
		if (!typed || !channelId || !dmCanSend) return;
		const text = filterOutgoing(typed);
		if (text === null) return;
		dmDraft = '';
		dmSendError = '';
		void scrollDmToBottom();
		const result = await sendMessage(channelId, text, 'text');
		// A message that did not leave keeps its words in the field.
		if (result.ok === false && result.reason !== 'empty') {
			if (!dmDraft) dmDraft = typed;
			dmSendError = $_('qrp.not_sent');
		}
	}

	function handleDmKeydown(event: KeyboardEvent): void {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			sendMicroDm();
		}
	}

	function openFullNotes(): void {
		if (scratchpad) scratchpad.openFull();
		else openNotesSurface();
	}

	let tray: HTMLElement;
	function liftOut(): void {
		const { left, top } = tray.getBoundingClientRect();
		floatScratchpad({ x: left + ($layoutStore.stubSide === 'left' ? 24 : -24), y: top - 24 });
	}

	function putBack(): void {
		stowScratchpad();
		expand();
	}

	function openFullDms(): void {
		if (microDmChannelId && microDmOther) {
			layoutStore.openDM(microDmChannelId, microDmOther);
			joinChannel(microDmChannelId);
		} else {
			layoutStore.openRightPanel('dms');
		}
	}

	function unpinMicroDm(): void {
		pinnedDmChannelId.set(null);
		pinnedDmOtherUser.set(null);
	}

	onDestroy(() => {
		stopResize();
	});

	function startResize(event: PointerEvent): void {
		if (event.button !== 0) return;
		event.preventDefault();
		isResizing = true;
		resizeStartY = event.clientY;
		resizeStartHeight = shownHeight;
		window.addEventListener('pointermove', handleResizeMove);
		window.addEventListener('pointerup', stopResize);
		window.addEventListener('pointercancel', stopResize);
	}

	function handleResizeMove(event: PointerEvent): void {
		if (!isResizing) return;
		const next = resizeStartHeight + (resizeStartY - event.clientY);
		if (next <= TRAY_COLLAPSE_THRESHOLD) {
			collapsed = true;
			return;
		}
		collapsed = false;
		trayHeight = Math.max(TRAY_MIN_HEIGHT, Math.min(maxHeight, next));
	}

	function stopResize(): void {
		isResizing = false;
		window.removeEventListener('pointermove', handleResizeMove);
		window.removeEventListener('pointerup', stopResize);
		window.removeEventListener('pointercancel', stopResize);
	}

	function handleSeparatorKeydown(event: KeyboardEvent): void {
		const step = event.shiftKey ? TRAY_STEP_LARGE : TRAY_STEP;
		let next: number | null = null;
		if (event.key === 'ArrowUp') next = shownHeight + step;
		else if (event.key === 'ArrowDown') next = shownHeight - step;
		else if (event.key === 'Home') next = TRAY_MIN_HEIGHT;
		else if (event.key === 'End') next = maxHeight;
		else if (event.key === 'Enter') {
			event.preventDefault();
			// The separator leaves with the expanded tray: focus moves to the chevron that reopens it.
			collapse();
			void tick().then(() => toggleButton?.focus());
			return;
		}
		if (next === null) return;
		event.preventDefault();
		trayHeight = Math.max(TRAY_MIN_HEIGHT, Math.min(maxHeight, next));
	}

	function resetHeight(): void {
		trayHeight = TRAY_DEFAULT_HEIGHT;
	}

	function collapse(): void {
		collapsed = true;
	}

	function expand(): void {
		collapsed = false;
		if (trayHeight < TRAY_MIN_HEIGHT) trayHeight = TRAY_DEFAULT_HEIGHT;
	}

	function toggle(): void {
		if (collapsed) expand();
		else collapse();
	}

	function formatTime(ts: number | undefined): string {
		if (!ts) return '';
		try {
			return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
		} catch {
			return '';
		}
	}

	function isOwnMessage(msg: Message, me: User | null): boolean {
		return msg.senderStableId === me?.id || isOwnAccountMessage(msg, me);
	}
</script>

<section
	bind:this={tray}
	class="scratch-tray"
	class:is-collapsed={collapsed}
	class:is-resizing={isResizing}
	style={collapsed ? undefined : `height: ${shownHeight}px;`}
	aria-label={$_('qrp.tray_aria')}
>
	{#if !collapsed}
		<!-- A focusable window splitter (WAI-ARIA separator with a value): ↑/↓ resize, Enter collapses. -->
		<!-- svelte-ignore a11y_no_noninteractive_tabindex a11y_no_noninteractive_element_interactions -->
		<div
			class="scratch-edge"
			role="separator"
			aria-orientation="horizontal"
			aria-label={$_('panels.scratchpad_resize')}
			aria-controls={`${trayId}-body`}
			aria-valuemin={TRAY_MIN_HEIGHT}
			aria-valuemax={maxHeight}
			aria-valuenow={shownHeight}
			tabindex="0"
			on:pointerdown={startResize}
			on:keydown={handleSeparatorKeydown}
			on:dblclick={resetHeight}
		></div>
	{/if}

	<div class="scratch-body" id={`${trayId}-body`} hidden={collapsed}>
		{#if hasDm}
			<div class="scratch-views">
				<Segmented mode="pressed" label={$_('qrp.tray_view')} options={viewOptions} bind:value={activeView} />
				{#if showingDm && $pinnedDmChannelId === microDmChannelId}
					<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={unpinMicroDm}>{$_('pinned.actions.unpin')}</button>
				{/if}
			</div>
		{/if}
		<!-- Once opened, the scratchpad stays mounted while collapsed so the band reports its real save state. -->
		<div class="scratch-pane" hidden={showingDm}>
			{#if scratchpadOpened}
				<QuickScratchpad bind:this={scratchpad} bind:status={scratchStatus} showFull={false} showStatus={false} embedded />
			{/if}
		</div>
		{#if showingDm && microDmOther}
			<section class="micro-dm" aria-label={$_('qrp.conv_with', { values: { name: microDmOther.username } })}>
				<div class="micro-dm-list" bind:this={dmListEl}>
					{#if recentDmMessages.length === 0}
						<p class="micro-dm-empty">{$_('qrp.no_messages')}</p>
					{:else}
						{#each recentDmMessages as msg (msg.id || msg.clientMessageId)}
							{@const { words, own } = $inFewWords(msg, microDmChannelId ?? '')}
							<div class="micro-dm-row" class:own={isOwnMessage(msg, $currentUser)}>
								<span class="micro-dm-meta">{formatTime(msg.timestamp)}</span>
								<span class="micro-dm-text" class:micro-dm-text--quiet={!own}>{words}</span>
							</div>
						{/each}
					{/if}
				</div>
				{#if dmCanSend}
					<div class="micro-dm-compose">
						<label class="w-field w-field--chrome micro-dm-field">
							<input
								type="text"
								bind:value={dmDraft}
								placeholder={$_('chat.compose.placeholder_dm', { values: { name: microDmOther.username } })}
								aria-label={$_('chat.compose.placeholder_dm', { values: { name: microDmOther.username } })}
								aria-describedby={dmSendError ? `${trayId}-dm-error` : undefined}
								on:keydown={handleDmKeydown}
							/>
						</label>
						<button
							type="button"
							class="w-ibtn w-ibtn--sm w-ibtn--edge micro-dm-send"
							aria-label={$_('camera.send')}
							aria-disabled={!dmDraft.trim()}
							on:click={sendMicroDm}
						>
							<Icon name="send" size={16} />
						</button>
					</div>
					{#if dmSendError}<p class="micro-dm-error" id={`${trayId}-dm-error`} role="alert">{dmSendError}</p>{/if}
				{:else}
					<div class="micro-dm-paused" role="status">
						<p class="micro-dm-paused-text">{$_('qrp.paused')}</p>
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={openFullDms}>{$_('qrp.open_in_dms')}</button>
					</div>
				{/if}
				<div class="micro-dm-colophon">
					<PrivacyBadge variant="colophon" input={{ channelType: microDmChannelType, policy: dmPolicy }} room={microDmOther.username} />
				</div>
			</section>
		{/if}
	</div>

	<!-- The footer band: on the same 80px rule as the sidebar foot and the composer. -->
	<div class="scratch-band">
		<label class="scratch-label" for={`${trayId}-toggle`}>
			<span class="scratch-glyph" aria-hidden="true"><Icon name={showingDm ? 'dm' : 'note'} size={18} /></span>
			<span class="scratch-words">
				<span class="scratch-title">{showingDm ? dmLabel : $_('shell.scratchpad')}</span>
				{#if showingDm}
					<span class="scratch-status">{$pinnedDmChannelId === microDmChannelId ? $_('dm.pinned') : $_('qrp.open_in_dms')}</span>
				{:else}
					<span class="scratch-status">{bandStatus}</span>
				{/if}
			</span>
		</label>
		{#if !collapsed}
			<button
				type="button"
				class="w-ibtn w-ibtn--sm"
				aria-label={showingDm ? $_('qrp.open_conv_dms') : $_('qrp.open_in_notes')}
				title={showingDm ? $_('qrp.open_conv_dms') : $_('qrp.open_in_notes')}
				on:click={showingDm ? openFullDms : openFullNotes}
			>
				<Icon name="expand" size={16} />
			</button>
		{/if}
		{#if !showingDm && !$scratchpadOut}
			<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('qrp.float_pad')} title={$_('qrp.float_pad')} on:click={liftOut}><Icon name="float" size={16} /></button>
		{/if}
		<span class="sr-only" role="alert">{bandAlert}</span>
		<button
			bind:this={toggleButton}
			type="button"
			id={`${trayId}-toggle`}
			class="w-ibtn w-ibtn--sm scratch-toggle"
			aria-expanded={!collapsed}
			aria-controls={`${trayId}-body`}
			aria-label={padElsewhere ? $_('qrp.put_back') : collapsed ? $_('qrp.expand') : $_('qrp.collapse')}
			title={padElsewhere ? $_('qrp.put_back') : undefined}
			on:click={padElsewhere ? putBack : toggle}
		>
			<Icon name={padElsewhere ? 'sidebarRight' : collapsed ? 'chevUp' : 'chevDown'} size={16} />
		</button>
	</div>
</section>

<style>
	/* The tray paints no surface of its own: it sits on the companion's flat --w-bg2 body. */
	.scratch-tray {
		position: relative;
		display: flex;
		flex-direction: column;
		flex: none;
		box-sizing: border-box;
		min-height: 0;
		border-top: var(--w-bw) solid var(--w-line);
		color: var(--w-text);
		font: var(--w-t-ui);
	}
	.scratch-tray.is-collapsed {
		height: var(--w-foot);
	}
	.scratch-tray.is-resizing {
		user-select: none;
	}

	:global(.mobile-workspace) .scratch-tray {
		display: none;
	}

	/* Resize edge: invisible at rest, a 2px accent line on hover, focus or drag. */
	.scratch-edge {
		position: absolute;
		top: -4px;
		left: 0;
		right: 0;
		z-index: 2;
		height: 8px;
		cursor: ns-resize;
		touch-action: none;
	}
	.scratch-edge::after {
		content: '';
		position: absolute;
		left: 0;
		right: 0;
		top: 3px;
		height: 2px;
		background: transparent;
		transition: background-color var(--w-dur-1) var(--w-ease);
	}
	.scratch-edge:hover::after,
	.scratch-edge:focus-visible::after,
	.scratch-tray.is-resizing .scratch-edge::after {
		background: var(--w-accent);
	}
	.scratch-edge:focus-visible {
		outline: none;
	}

	.scratch-body {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-height: 0;
	}
	.scratch-body[hidden],
	.scratch-pane[hidden] {
		display: none;
	}
	.scratch-pane {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-height: 0;
	}
	.scratch-views {
		display: flex;
		flex: none;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 10px 12px 2px 16px;
	}
	.scratch-views :global(.w-seg) {
		min-width: 0;
		max-width: 100%;
	}

	/* ---------- the band ---------- */
	.scratch-band {
		display: flex;
		flex: none;
		align-items: center;
		gap: 4px;
		box-sizing: border-box;
		height: calc(var(--w-foot) - var(--w-bw));
		padding: 0 12px 0 20px;
	}
	.scratch-tray:not(.is-collapsed) .scratch-band {
		border-top: var(--w-bw) solid var(--w-line);
		height: var(--w-foot);
	}
	.scratch-label {
		display: flex;
		flex: 1 1 auto;
		align-items: center;
		gap: 12px;
		min-width: 0;
		cursor: pointer;
	}
	.scratch-glyph {
		display: grid;
		flex: none;
		place-items: center;
		color: var(--w-mute);
	}
	.scratch-words {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.scratch-title {
		overflow: hidden;
		color: var(--w-text);
		font: var(--w-t-label);
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.scratch-status {
		overflow: hidden;
		color: var(--w-faint);
		font: var(--w-t-micro);
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.scratch-band .w-ibtn:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}

	/* ---------- the conversation view ---------- */
	.micro-dm {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-height: 0;
	}
	.micro-dm-list {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		gap: 6px;
		min-height: 0;
		overflow-y: auto;
		padding: 8px 16px;
	}
	.micro-dm-empty {
		margin: 0;
		padding: 8px 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.micro-dm-row {
		display: flex;
		flex-direction: column;
		gap: 2px;
		align-self: flex-start;
		max-width: 92%;
	}
	.micro-dm-row.own {
		align-self: flex-end;
		text-align: end;
	}
	.micro-dm-meta {
		color: var(--w-faint);
		font: var(--w-t-micro);
	}
	.micro-dm-text {
		color: var(--w-text);
		font: var(--w-t-small);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	/* Words about a message ("Image", "Spoiler"), not its own. */
	.micro-dm-text--quiet {
		color: var(--w-mute);
	}
	.micro-dm-compose {
		display: flex;
		flex: none;
		align-items: center;
		gap: 8px;
		padding: 6px 12px 10px 16px;
	}
	.micro-dm-field {
		flex: 1 1 auto;
	}
	:global(:root) .micro-dm-field > input[type='text'] {
		min-height: 0;
		height: 100%;
		padding: 0;
		border: 0;
		border-radius: 0;
		background: transparent;
		box-shadow: none;
		color: var(--w-text);
		font: inherit;
		outline: none;
	}
	.micro-dm-send[aria-disabled='true'] {
		opacity: 0.45;
		cursor: not-allowed;
	}
	.micro-dm-error {
		margin: 0;
		padding: 0 16px 4px;
		color: var(--w-danger);
		font: var(--w-t-small);
	}
	.micro-dm-paused {
		display: flex;
		flex: none;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 4px 8px;
		padding: 6px 12px 6px 16px;
	}
	.micro-dm-paused-text {
		flex: 1 1 160px;
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.micro-dm-paused .w-btn:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}
	/* Who can read this conversation: the composer's colophon (§7.20), under the field. */
	.micro-dm-colophon {
		flex: none;
		min-width: 0;
		padding: 0 12px 8px 16px;
	}

	@media (pointer: coarse) {
		.scratch-band .w-ibtn {
			width: 44px;
			height: 44px;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.scratch-edge::after {
			transition: none;
		}
	}
</style>
