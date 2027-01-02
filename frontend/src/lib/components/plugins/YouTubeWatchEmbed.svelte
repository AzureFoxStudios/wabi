<script lang="ts">
	import { confirmAction, splitQuestion } from '$lib/confirm';
	import { _ } from '$lib/i18n';
	import { onDestroy, onMount } from 'svelte';
	import { getSocket } from '$lib/socket';
	import { embedsBlocked } from '$lib/desktopEmbeds';
	import EmbedNotice from '../EmbedNotice.svelte';
	import ArtAssetsOverlay from './ArtAssetsOverlay.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import './YouTubeWatchEmbed.css';

	interface QueueItem { id: string; videoId: string; title?: string; requestedBy?: string; }
	interface VoteState { id: string; yes: string[]; no: string[]; threshold: number; }
	interface WatchRoomState { channelId: string; currentVideoId?: string; positionSec: number; isPlaying: boolean; playbackRate: number; controlMode: 'open' | 'presenter' | 'vote'; presenterUserId?: string; queue: QueueItem[]; videoRequestStats?: Record<string, { count: number; lastRequestedAt: number; lastRequestedBy?: string }>; queueModerated?: boolean; pendingQueue?: QueueItem[]; pendingVote?: VoteState; updatedAt: number; updatedBy?: string; }
	type YTPlayerState = -1 | 0 | 1 | 2 | 3 | 5;

	export let url: string;
	export let channelId: string;

	const socket = getSocket();
	let room: WatchRoomState | null = null;
	let expanded = false;
	let overlayEnabled = false;
	/** Pressed "Queue This Video", and the server has not answered yet. */
	let asked = false;
	let seekInput = '0';
	/** A time somebody typed. The clock leaves it alone until they go there or fold the panel. */
	let seekTyped = false;
	let infoMessage = '';
	let playerHost: HTMLDivElement | null = null;
	let player: any = null;
	let playerReady = false;
	let localPollTimer: ReturnType<typeof setInterval> | null = null;
	let suppressLocalEventsUntil = 0;
	let localState: YTPlayerState = -1;
	let videoTitles: Record<string, string> = {};
	const loadingTitles = new Set<string>();

	function extractVideoId(input: string): string | null {
		const raw = input.trim();
		if (!raw) return null;
		const idPattern = /^[a-zA-Z0-9_-]{11}$/;
		if (idPattern.test(raw)) return raw;
		try {
			const parsed = new URL(raw);
			if (parsed.hostname.includes('youtu.be')) { const shortId = parsed.pathname.replace('/', '').trim(); return idPattern.test(shortId) ? shortId : null; }
			if (parsed.hostname.includes('youtube.com')) { const v = parsed.searchParams.get('v') || ''; if (idPattern.test(v)) return v; const parts = parsed.pathname.split('/').filter(Boolean); const idx = parts.findIndex((p) => p === 'embed' || p === 'shorts'); if (idx >= 0 && parts[idx + 1] && idPattern.test(parts[idx + 1])) return parts[idx + 1]; }
		} catch { return null; }
		return null;
	}
	function thumbFor(videoId: string): string { return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`; }
	function titleFor(item: QueueItem | null, titles = videoTitles): string { if (!item) return $_('yt.unknown_video'); return item.title || titles[item.videoId] || $_('yt.video_n', { values: { id: item.videoId } }); }
	function requestCountFor(videoId?: string, state = room): number { if (!videoId) return 0; return state?.videoRequestStats?.[videoId]?.count || 0; }
	function displayId(videoId?: string): string { if (!videoId) return ''; return videoId.length > 8 ? `${videoId.slice(0, 8)}...` : videoId; }
	async function ensureVideoTitle(videoId: string): Promise<void> {
		if (!videoId || videoTitles[videoId] || loadingTitles.has(videoId)) return;
		loadingTitles.add(videoId);
		try {
			const target = `https://www.youtube.com/watch?v=${videoId}`;
			const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(target)}&format=json`;
			const res = await fetch(endpoint);
			if (!res.ok) return;
			const data = await res.json();
			const title = typeof data?.title === 'string' ? data.title.trim() : '';
			if (title) videoTitles = { ...videoTitles, [videoId]: title };
		} catch {} finally { loadingTitles.delete(videoId); }
	}

	$: initialVideoId = extractVideoId(url);
	$: activeVideoId = room?.currentVideoId || initialVideoId;
	$: queued = placeOf(initialVideoId, room) !== null;
	$: canPresent = Boolean(socket && room && (room.controlMode === 'open' || !room.presenterUserId || room.presenterUserId === socket.id));
	$: canManageQueue = Boolean(canPresent && room?.controlMode !== 'vote');
	$: canModerateQueue = Boolean(canManageQueue);
	$: nowPlayingItem = activeVideoId ? ({ id: activeVideoId, videoId: activeVideoId } as QueueItem) : null;
	$: if (activeVideoId) void ensureVideoTitle(activeVideoId);
	$: if (room?.queue?.length) room.queue.forEach((item) => void ensureVideoTitle(item.videoId));
	$: if (room?.pendingQueue?.length) room.pendingQueue.forEach((item) => void ensureVideoTitle(item.videoId));

	function modeWord(mode: string): string { return mode === 'open' ? $_('common.open') : mode === 'vote' ? $_('yt.mode_vote') : $_('yt.mode_presenter'); }
		function actionWord(type: string): string { return type === 'play' ? $_('yt.action_play') : type === 'pause' ? $_('yt.action_pause') : type === 'seek' ? $_('yt.action_seek') : type === 'skip' ? $_('yt.action_skip') : type; }
		function emitWatch(event: string, payload: Record<string, any> = {}): void { if (!socket || !channelId) return; socket.emit(event, { channelId, ...payload }); }
	function requestState(): void { emitWatch('watch:get-state'); }
	function queueThisVideo(): void { if (!initialVideoId) return; asked = true; emitWatch('watch:add', { url }); }
	/** Where the server has a video: waiting for a yes, in the room (queued or playing), or nowhere. */
	function placeOf(videoId: string | null, state: WatchRoomState | null): 'pending' | 'room' | null {
		const isIt = (item: QueueItem) => item.videoId === videoId;
		if (!videoId || !state) return null;
		if (state.pendingQueue?.some(isIt)) return 'pending';
		return state.currentVideoId === videoId || state.queue?.some(isIt) ? 'room' : null;
	}
	function showPosition(seconds: number): void { if (!seekTyped) seekInput = String(Math.round(seconds)); }
	function claimPresenter(): void { emitWatch('watch:presenter:set'); }
	function setMode(mode: 'open' | 'presenter' | 'vote'): void { emitWatch('watch:mode:set', { mode }); }
	function startVote(actionType: 'play' | 'pause' | 'seek' | 'skip'): void { const payload: Record<string, any> = { actionType }; if (actionType === 'seek') { const positionSec = Number.parseFloat(seekInput); if (!Number.isFinite(positionSec)) return; payload.positionSec = positionSec; } emitWatch('watch:vote:start', payload); }
	function castVote(approve: boolean): void { emitWatch('watch:vote:cast', { approve }); }
	function play(): void { if (room?.controlMode === 'vote') { startVote('play'); return; } emitWatch('watch:play', { positionSec: room?.positionSec || 0 }); }
	function pause(): void { if (room?.controlMode === 'vote') { startVote('pause'); return; } emitWatch('watch:pause', { positionSec: room?.positionSec || 0 }); }
	function seek(): void { const positionSec = Number.parseFloat(seekInput); if (!Number.isFinite(positionSec)) return; seekTyped = false; if (room?.controlMode === 'vote') { startVote('seek'); return; } emitWatch('watch:seek', { positionSec }); }
	function skip(): void { if (room?.controlMode === 'vote') { startVote('skip'); return; } emitWatch('watch:skip'); }
	function queuePlayNow(queueId: string): void { emitWatch('watch:queue:play-now', { queueId }); }
	function queuePlayNext(queueId: string): void { emitWatch('watch:queue:play-next', { queueId }); }
	function queueMove(queueId: string, direction: 'up' | 'down'): void { emitWatch('watch:queue:move', { queueId, direction }); }
	function queueRemove(queueId: string): void { emitWatch('watch:queue:remove', { queueId }); }
	async function queueClear(): Promise<void> { if (!room?.queue?.length || !(await confirmAction({ ...splitQuestion($_('yt.clear_queue_confirm')), confirm: $_('ask.clear'), cancel: $_('common.cancel'), danger: true }))) return; emitWatch('watch:queue:clear'); }
	function setQueueModeration(enabled: boolean): void { emitWatch('watch:queue:moderation:set', { enabled }); }
	function queueApprove(queueId: string): void { emitWatch('watch:queue:approve', { queueId }); }
	function queueReject(queueId: string): void { emitWatch('watch:queue:reject', { queueId }); }
	function applySuppressWindow(ms = 1400): void { suppressLocalEventsUntil = Date.now() + ms; }
	function shouldSuppressLocalEvents(): boolean { return Date.now() < suppressLocalEventsUntil; }
	function syncPlayer(state: WatchRoomState): void {
		if (!player || !playerReady) return;
		applySuppressWindow();
		try {
			const current = Number(player.getCurrentTime?.() || 0);
			const drift = Math.abs(current - state.positionSec);
			if (Number.isFinite(state.positionSec) && drift > 1.1) player.seekTo?.(state.positionSec, true);
			if (Number.isFinite(state.playbackRate)) player.setPlaybackRate?.(state.playbackRate);
			if (state.isPlaying) player.playVideo?.(); else player.pauseVideo?.();
		} catch {}
	}
	function onPlayerStateChange(event: { data: number }): void {
		localState = (event.data ?? -1) as YTPlayerState;
		if (!room || shouldSuppressLocalEvents()) return;
		if (localState === 1) { const positionSec = Number(player?.getCurrentTime?.() || room.positionSec || 0); emitWatch('watch:play', { positionSec }); }
		else if (localState === 2) { const positionSec = Number(player?.getCurrentTime?.() || room.positionSec || 0); emitWatch('watch:pause', { positionSec }); }
	}
	async function ensureYouTubeAPI(): Promise<void> {
		if (typeof window === 'undefined') return;
		const yt = (window as any).YT;
		if (yt?.Player) return;
		await new Promise<void>((resolve) => {
			const existing = document.querySelector<HTMLScriptElement>('script[data-youtube-api="1"]');
			if (!existing) { const script = document.createElement('script'); script.src = 'https://www.youtube.com/iframe_api'; script.async = true; script.setAttribute('data-youtube-api', '1'); document.head.appendChild(script); }
			const prev = (window as any).onYouTubeIframeAPIReady;
			(window as any).onYouTubeIframeAPIReady = () => { if (typeof prev === 'function') prev(); resolve(); };
			const check = () => { if ((window as any).YT?.Player) { resolve(); return true; } return false; };
			if (check()) return;
			const timer = setInterval(() => { if (check()) clearInterval(timer); }, 50);
		});
	}
	async function mountPlayer(): Promise<void> {
		if (embedsBlocked() || !expanded || !playerHost || !activeVideoId) return;
		await ensureYouTubeAPI();
		if (!expanded || !playerHost || !activeVideoId) return;
		if (player) { try { const currentId = player.getVideoData?.()?.video_id; if (currentId !== activeVideoId) { applySuppressWindow(); player.loadVideoById?.(activeVideoId); } } catch {} return; }
		const YT = (window as any).YT;
		player = new YT.Player(playerHost, { videoId: activeVideoId, playerVars: { rel: 0, modestbranding: 1, playsinline: 1 }, events: { onReady: () => { playerReady = true; if (room) syncPlayer(room); }, onStateChange: onPlayerStateChange } });
		// Runs as long as this player does, so it is there again when the panel is opened again.
		localPollTimer = setInterval(() => { if (!playerReady) return; try { const t = Number(player.getCurrentTime?.() || 0); if (Number.isFinite(t)) showPosition(t); } catch {} }, 600);
	}
	function destroyPlayer(): void { playerReady = false; seekTyped = false; if (localPollTimer) { clearInterval(localPollTimer); localPollTimer = null; } if (player?.destroy) { try { player.destroy(); } catch {} } player = null; }
	function onWatchState(state: WatchRoomState): void { if (!state || state.channelId !== channelId) return; room = state; showPosition(state.positionSec || 0); if (expanded) syncPlayer(state); const place = placeOf(initialVideoId, state); if (asked && place) { asked = false; infoMessage = $_(place === 'pending' ? 'yt.queued_pending' : 'yt.queued_room'); } }
	function onWatchAction(action: { channelId: string; type: string; payload?: Record<string, any> }): void {
		if (!action || action.channelId !== channelId) return;
		if (action.type === 'play') { applySuppressWindow(); player?.playVideo?.(); }
		if (action.type === 'pause') { applySuppressWindow(); player?.pauseVideo?.(); }
		if (action.type === 'seek' && Number.isFinite(action.payload?.positionSec)) { applySuppressWindow(); player?.seekTo?.(action.payload?.positionSec, true); showPosition(action.payload?.positionSec || 0); }
		if (action.type === 'skip') infoMessage = $_('yt.skipped');
	}
	function onWatchError(payload: { message?: string }): void { asked = false; if (payload?.message) infoMessage = payload.message; }
	function onVoteResolved(payload: { channelId: string; passed: boolean; action: { type: string } }): void { if (!payload || payload.channelId !== channelId) return; infoMessage = payload.passed ? $_('yt.vote_passed', { values: { action: actionWord(payload.action.type) } }) : $_('yt.vote_failed', { values: { action: actionWord(payload.action.type) } }); }
	function onQueuedPending(payload: { channelId: string }): void { if (!payload || payload.channelId !== channelId) return; asked = false; infoMessage = $_('yt.submitted_approval'); }

	onMount(() => {
		if (!socket) return;
		socket.on('watch:state', onWatchState);
		socket.on('watch:action', onWatchAction);
		socket.on('watch:error', onWatchError);
		socket.on('watch:vote:resolved', onVoteResolved);
		socket.on('watch:queued:pending', onQueuedPending);
		requestState();
		return () => { socket.off('watch:state', onWatchState); socket.off('watch:action', onWatchAction); socket.off('watch:error', onWatchError); socket.off('watch:vote:resolved', onVoteResolved); socket.off('watch:queued:pending', onQueuedPending); };
	});
	onDestroy(() => { destroyPlayer(); });
	// The box for the player is there only once the open panel has been drawn.
	$: if (expanded && playerHost) void mountPlayer(); else if (!expanded) destroyPlayer();
	$: if (expanded && player && playerReady && activeVideoId) { try { const currentId = player.getVideoData?.()?.video_id; if (currentId !== activeVideoId) { applySuppressWindow(); player.loadVideoById?.(activeVideoId); } } catch {} }
</script>

<div class="watch-embed">
	<div class="watch-row">
		<button type="button" class="w-btn w-btn--sm" aria-expanded={expanded} on:click={() => (expanded = !expanded)}><Icon name="screen" />{expanded ? $_('yt.hide_panel') : $_('yt.open_panel')}</button>
		<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={queueThisVideo} disabled={!initialVideoId || queued}><Icon name={queued ? 'check' : 'plus'} />{queued ? $_('yt.queued_btn') : $_('yt.queue_this')}</button>
		<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={requestState}><Icon name="refresh" />{$_('yt.refresh')}</button>
	</div>

	{#if expanded}
		<div class="watch-stage">
			{#if activeVideoId && embedsBlocked()}<EmbedNotice name="YouTube" href={`https://www.youtube.com/watch?v=${activeVideoId}`} />{:else if activeVideoId}<div bind:this={playerHost} class="player-host" aria-label={$_('yt.player_aria')}></div>{:else}<div class="no-video">{$_('yt.invalid_link')}</div>{/if}
			<ArtAssetsOverlay channelId={channelId} enabled={overlayEnabled} />
		</div>

		<div class="watch-row">
			<button type="button" class="w-btn w-btn--sm" on:click={play} disabled={!canPresent && room?.controlMode !== 'vote'}><Icon name="play" />{$_('yt.play')}</button>
			<button type="button" class="w-btn w-btn--sm" on:click={pause} disabled={!canPresent && room?.controlMode !== 'vote'}><Icon name="pause" />{$_('yt.pause')}</button>
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={skip} disabled={!canPresent && room?.controlMode !== 'vote'}>{$_('login.wizard.skip')}</button>
			<span class="watch-seek">
				<input class="w-field" type="number" min="0" step="1" bind:value={seekInput} on:input={() => (seekTyped = true)} on:blur={() => { if (Number.isNaN(Number.parseFloat(seekInput))) seekTyped = false; }} placeholder={$_('yt.seek_placeholder')} aria-label={$_('yt.seek_placeholder')} />
				<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={seek} disabled={!canPresent && room?.controlMode !== 'vote'}>{$_('yt.seek')}</button>
			</span>
			<label class="w-choice"><input type="checkbox" class="w-check" bind:checked={overlayEnabled} /><span>{$_('yt.art_overlay')}</span></label>
		</div>

		<div class="watch-row">
			<Segmented
				label={$_('yt.who_controls')}
				options={(['open', 'presenter', 'vote'] as const).map((value) => ({ value, label: modeWord(value) }))}
				value={room?.controlMode || 'presenter'}
				onchange={(value) => setMode(value as 'open' | 'presenter' | 'vote')}
			/>
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={claimPresenter}>{$_('yt.claim_presenter')}</button>
			{#if canModerateQueue}<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={() => setQueueModeration(!(room?.queueModerated || false))}>{room?.queueModerated ? $_('yt.disable_mod') : $_('yt.enable_mod')}</button>{/if}
			{#if room?.pendingVote}<button type="button" class="w-btn w-btn--sm" on:click={() => castVote(true)}><Icon name="check" />{$_('yt.vote_yes')}</button><button type="button" class="w-btn w-btn--sm" on:click={() => castVote(false)}><Icon name="x" />{$_('yt.vote_no')}</button>{/if}
		</div>

		<section class="watch-queue">
			<h5>{$_('yt.now_playing')}</h5>
			{#if nowPlayingItem}
				<article class="queue-card">
					<img src={thumbFor(nowPlayingItem.videoId)} alt={$_('yt.now_thumb_alt')} loading="lazy" />
					<div class="queue-words">
						<strong>{titleFor(nowPlayingItem, videoTitles)}</strong>
						<span>{$_('yt.id_value', { values: { id: displayId(nowPlayingItem.videoId) } })} · {$_('yt.time_value', { values: { seconds: Math.round(room?.positionSec || 0) } })}</span>
						{#if requestCountFor(nowPlayingItem.videoId, room) > 1}<span class="queue-hot">{$_('yt.requested_times', { values: { count: requestCountFor(nowPlayingItem.videoId, room) } })}</span>{/if}
					</div>
				</article>
			{:else}<p>{$_('yt.nothing_playing')}</p>{/if}

			<div class="queue-head">
				<h5>{$_('yt.up_next')}<span class="w-count">{room?.queue?.length || 0}</span></h5>
				{#if room?.queue?.length}<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={queueClear} disabled={!canManageQueue}>{$_('yt.clear_queue')}</button>{/if}
			</div>
			{#if room?.queue?.length}
				{#each room.queue as item, idx (item.id)}
					<article class="queue-card">
						<img src={thumbFor(item.videoId)} alt={$_('yt.queue_thumb_alt')} loading="lazy" />
						<div class="queue-words">
							<strong>{titleFor(item, videoTitles)}</strong>
							<span>{#if item.requestedBy}{$_('yt.added_by', { values: { name: item.requestedBy } })}{:else}{$_('yt.added_unknown')}{/if}</span>
							{#if requestCountFor(item.videoId, room) > 1}<span class="queue-hot">{$_('yt.requested_times', { values: { count: requestCountFor(item.videoId, room) } })}</span>{/if}
						</div>
						{#if canManageQueue}
							<div class="queue-acts">
								<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={() => queuePlayNow(item.id)}>{$_('yt.now_btn')}</button>
								<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={() => queuePlayNext(item.id)} disabled={idx === 0}>{$_('messages.viewer.next')}</button>
								<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => queueMove(item.id, 'up')} disabled={idx === 0} aria-label={$_('yt.up_btn')} title={$_('yt.up_btn')}><Icon name="chevUp" /></button>
								<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => queueMove(item.id, 'down')} disabled={idx === (room?.queue?.length || 0) - 1} aria-label={$_('yt.down_btn')} title={$_('yt.down_btn')}><Icon name="chevDown" /></button>
								<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => queueRemove(item.id)} aria-label={$_('yt.remove_btn')} title={$_('yt.remove_btn')}><Icon name="x" /></button>
							</div>
						{/if}
					</article>
				{/each}
			{:else}<p>{$_('yt.queue_empty')}</p>{/if}

			{#if room?.queueModerated}
				<h5>{$_('yt.pending_approval')}<span class="w-count">{room?.pendingQueue?.length || 0}</span></h5>
				{#if room?.pendingQueue?.length}
					{#each room.pendingQueue as item (item.id)}
						<article class="queue-card">
							<img src={thumbFor(item.videoId)} alt={$_('yt.pending_thumb_alt')} loading="lazy" />
							<div class="queue-words">
								<strong>{titleFor(item, videoTitles)}</strong>
								<span>{#if item.requestedBy}{$_('yt.requested_by', { values: { name: item.requestedBy } })}{:else}{$_('yt.requested_unknown')}{/if}</span>
								{#if requestCountFor(item.videoId, room) > 1}<span class="queue-hot">{$_('yt.requested_times', { values: { count: requestCountFor(item.videoId, room) } })}</span>{/if}
							</div>
							{#if canModerateQueue}<div class="queue-acts"><button type="button" class="w-btn w-btn--sm" on:click={() => queueApprove(item.id)}>{$_('yt.approve')}</button><button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={() => queueReject(item.id)}>{$_('yt.reject')}</button></div>{/if}
						</article>
					{/each}
				{:else}<p>{$_('yt.no_pending')}</p>{/if}
			{/if}
		</section>
	{/if}

	{#if infoMessage}<p role="status">{infoMessage}</p>{/if}
</div>
