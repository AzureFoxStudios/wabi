<!--
	Watch: one YouTube video, everybody at the same second.
	The player loads only after Join. Volume is this device's.
-->
<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { currentChannel, currentUser } from '$lib/socket';
	import { userLookup, getUserByIdentityId } from '$lib/userLookupStore';
	import { embedsBlocked } from '$lib/desktopEmbeds';
	import { openRightPanel } from '$lib/layoutStoreRightPanel';
	import { selectWorkspaceView } from '$lib/workspaceNavigationState';
	import EmbedNotice from './EmbedNotice.svelte';
	import Icon from './ui/Icon.svelte';
	import {
		addWatch,
		currentWatchRoom,
		endedWatch,
		joinWatch,
		leaveWatch,
		modeWatch,
		moveWatch,
		pauseWatch,
		playWatch,
		readWatchVolume,
		removeWatch,
		seekWatch,
		skipWatch,
		titleForWatch,
		voteWatch,
		watchClockGuess,
		watchError,
		watchJoined,
		watchPlayerOwner,
		watchReceivedAt,
		writeWatchVolume
	} from '$lib/watchTogether';
	import { JUMP_SEC, nextJumpWaitMs, playbackRateFor, positionAt } from '$lib/watchClock';
	import { youtubeIdFrom } from '$lib/watchId';
	import { watchViewOpen } from '$lib/watchView';
	import { currentWatchNotice } from '$lib/watchPresence';
	import './WatchView.css';

	let { compact = false }: { compact?: boolean } = $props();

	let paste = $state('');
	let pasteError = $state('');
	let volume = $state(readWatchVolume());
	let soundBlocked = $state(false);
	let playerHost: HTMLDivElement | null = $state(null);
	let stageBox: HTMLDivElement | null = $state(null);
	let player: any = null;
	let playerReady = $state(false);
	let tick: ReturnType<typeof setInterval> | null = null;
	let shownSec = $state(0);
	let durationSec = $state(0);
	let pulling = $state(false);
	let pullSec = $state(0);
	let scriptFailed = $state(false);
	let videoFailed = $state(false);
	let slowLine = $state(false);
	let captions = $state(false);
	let jumpTries = 0;
	let lastJumpAt = 0;
	let jumpBusyUntil = 0;
	let lastJumpTook = 0;
	let stuckSince = 0;
	let lastPlayerSec = 0;
	let playAskedAt = 0;
	let arrowTimer: ReturnType<typeof setTimeout> | null = null;
	let arrowTarget = 0;
	const mine = $derived(compact ? 'panel' : 'stage');
	const iphone = typeof navigator !== 'undefined' && /iPhone|iPad|iPod/.test(navigator.userAgent);

	const channelId = $derived($currentChannel);
	const room = $derived($currentWatchRoom);
	const notice = $derived($currentWatchNotice);
	const joined = $derived(Boolean(channelId && $watchJoined[channelId]));
	const runningTitle = $derived(room?.title || notice?.title || '');
	const running = $derived(Boolean(room?.videoId || notice?.running));
	const me = $derived($currentUser?.id ?? '');
	const owner = $derived($watchPlayerOwner);
	const holdsPlayer = $derived(owner === mine || owner === null);
	const canControl = $derived.by(() => {
		if (!room || !joined) return false;
		if (room.control === 'starter') return room.starterUserId === me;
		return true;
	});
	const errorText = $derived.by(() => {
		const err = $watchError;
		if (!err || err.channelId !== channelId) return '';
		const key = `watch.err_${err.code}`;
		const said = $_(key);
		return said === key ? $_('watch.err_cannot_write') : said;
	});

	function nameOf(userId: string | null | undefined, fallback = ''): string {
		return getUserByIdentityId(userId ?? undefined, $userLookup)?.username || fallback || $_('watch.someone');
	}

	function peopleWord(n: number): string {
		return n === 1 ? $_('watch.one_person') : $_('watch.n_people', { values: { n } });
	}

	function clockOf() {
		if (!room || !channelId) return null;
		return {
			positionSec: room.positionSec,
			atMs: room.atMs,
			playing: room.playing,
			serverTimeMs: room.serverTimeMs
		};
	}

	function sharedNow(): number {
		const clock = clockOf();
		if (!clock || !channelId) return 0;
		return positionAt(clock, Date.now(), $watchReceivedAt[channelId] ?? Date.now(), $watchClockGuess);
	}

	function formatSec(sec: number): string {
		const whole = Math.max(0, Math.floor(sec));
		const m = Math.floor(whole / 60);
		const s = String(whole % 60).padStart(2, '0');
		return `${m}:${s}`;
	}

	async function loadApi(): Promise<void> {
		if (typeof window === 'undefined') return;
		const yt = (window as any).YT;
		if (yt?.Player) return;
		scriptFailed = false;
		await new Promise<void>((resolve, reject) => {
			const existing = document.querySelector<HTMLScriptElement>('script[data-youtube-api="1"]');
			if (!existing) {
				const script = document.createElement('script');
				script.src = 'https://www.youtube.com/iframe_api';
				script.async = true;
				script.setAttribute('data-youtube-api', '1');
				document.head.appendChild(script);
			}
			const prev = (window as any).onYouTubeIframeAPIReady;
			(window as any).onYouTubeIframeAPIReady = () => {
				if (typeof prev === 'function') prev();
				resolve();
			};
			const started = Date.now();
			const timer = setInterval(() => {
				if ((window as any).YT?.Player) {
					clearInterval(timer);
					resolve();
					return;
				}
				if (Date.now() - started > 15_000) {
					clearInterval(timer);
					reject(new Error('script'));
				}
			}, 50);
		});
	}

	function applyVolume(): void {
		try {
			player?.setVolume?.(volume);
			if (volume === 0) player?.mute?.();
			else player?.unMute?.();
		} catch {
			/* player gone */
		}
	}

	function frameHasFocus(): boolean {
		const active = document.activeElement;
		const frame = playerHost?.querySelector('iframe');
		return Boolean(frame && (active === frame || frame.contains(active)));
	}

	function pageInSight(): boolean {
		return document.visibilityState === 'visible';
	}

	function personPressed(): boolean {
		return pageInSight() && frameHasFocus();
	}

	async function mountPlayer(): Promise<void> {
		if (embedsBlocked() || !joined || !playerHost || !room?.videoId || !holdsPlayer) return;
		try {
			await loadApi();
		} catch {
			scriptFailed = true;
			return;
		}
		if (!joined || !playerHost || !room?.videoId || !holdsPlayer) return;
		if (player) {
			try {
				if (player.getVideoData?.()?.video_id !== room.videoId) {
					videoFailed = false;
					player.loadVideoById?.(room.videoId);
				}
			} catch {
				destroyPlayer();
			}
			if (player) return;
		}
		const node = document.createElement('div');
		playerHost.replaceChildren(node);
		const YT = (window as any).YT;
		const lang = ($currentLocale || 'en').slice(0, 2);
		player = new YT.Player(node, {
			videoId: room.videoId,
			host: 'https://www.youtube-nocookie.com',
			playerVars: {
				rel: 0,
				modestbranding: 1,
				playsinline: 1,
				controls: 0,
				disablekb: 1,
				cc_load_policy: captions ? 1 : 0,
				hl: lang,
				origin: location.origin
			},
			events: {
				onReady: () => {
					playerReady = true;
					applyVolume();
					playAskedAt = Date.now();
					syncPlayer(true);
				},
				onAutoplayBlocked: () => {
					soundBlocked = true;
					try {
						player?.mute?.();
						player?.playVideo?.();
					} catch {
						/* gone */
					}
				},
				onError: (event: { data: number }) => {
					if ([2, 5, 100, 101, 150].includes(event.data)) videoFailed = true;
				},
				onStateChange: (event: { data: number }) => {
					if (!room || !channelId) return;
					if (event.data === 0 && room.itemId) endedWatch(channelId, room.itemId);
					if (!personPressed()) {
						syncPlayer(true);
						return;
					}
					if (event.data === 1 && !room.playing && canControl) playWatch(channelId, player.getCurrentTime?.());
					if (event.data === 2 && room.playing && canControl) pauseWatch(channelId, player.getCurrentTime?.());
				}
			}
		});
	}

	function destroyPlayer(): void {
		playerReady = false;
		if (player?.destroy) {
			try {
				player.destroy();
			} catch {
				/* already gone */
			}
		}
		player = null;
		playerHost?.replaceChildren();
	}

	function liveStream(): boolean {
		try {
			if (typeof player?.getDuration !== 'function') return false;
			return Number(player.getDuration() ?? 0) === 0;
		} catch {
			return false;
		}
	}

	function syncPlayer(force = false): void {
		if (!playerReady || !player || !room) return;
		const want = sharedNow();
		if (!pulling) shownSec = want;
		try {
			durationSec = Number(player.getDuration?.() ?? 0) || durationSec;
			if (liveStream()) return;
			const state = player.getPlayerState?.();
			if (state === 3 || state === -1) {
				if (!stuckSince) stuckSince = Date.now();
				if (Date.now() - stuckSince > 10_000) slowLine = true;
				return;
			}
			stuckSince = 0;
			slowLine = false;
			const here = Number(player.getCurrentTime?.() ?? 0);
			const gap = Math.abs(here - want);
			if (room.playing && state !== 1) {
				player.playVideo?.();
				if (!playAskedAt) playAskedAt = Date.now();
				if (Date.now() - playAskedAt > 1500 && player.getPlayerState?.() !== 1) soundBlocked = true;
			}
			if (!room.playing && state === 1) player.pauseVideo?.();
			if (!room.playing) {
				player.setPlaybackRate?.(1);
				if (gap > 0.3) player.seekTo?.(want, true);
				return;
			}
			if (Date.now() < jumpBusyUntil) return;
			if (gap < 0.3) {
				player.setPlaybackRate?.(1);
				jumpTries = 0;
				return;
			}
			if (gap <= JUMP_SEC) {
				player.setPlaybackRate?.(playbackRateFor(here, want));
				return;
			}
			const wait = nextJumpWaitMs(jumpTries);
			if (!force && Date.now() - lastJumpAt < wait) return;
			const started = Date.now();
			const land = want + lastJumpTook / 1000;
			player.seekTo?.(land, true);
			lastJumpAt = Date.now();
			jumpTries += 1;
			jumpBusyUntil = Date.now() + 800;
			const settle = setInterval(() => {
				if (!player) {
					clearInterval(settle);
					return;
				}
				if (player.getPlayerState?.() === 1) {
					lastJumpTook = Date.now() - started;
					jumpBusyUntil = 0;
					clearInterval(settle);
				}
			}, 100);
		} catch {
			/* player not ready */
		}
	}

	async function join(): Promise<void> {
		if (!channelId) return;
		joinWatch(channelId);
	}

	async function waitJoined(id: string): Promise<void> {
		joinWatch(id);
		for (let i = 0; i < 40; i++) {
			if ($watchJoined[id]) return;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}

	async function addPaste(start: boolean): Promise<void> {
		pasteError = '';
		const id = youtubeIdFrom(paste);
		if (!id || !channelId) {
			pasteError = $_('watch.bad_link');
			return;
		}
		const title = await titleForWatch(id);
		if (!joined) await waitJoined(channelId);
		addWatch(channelId, id, title);
		paste = '';
		if (start) await waitJoined(channelId);
	}

	function setVolume(next: number): void {
		volume = next;
		writeWatchVolume(next);
		applyVolume();
		if (next > 0) soundBlocked = false;
	}

	function togglePlay(): void {
		if (!channelId || !canControl) return;
		if (room?.playing) pauseWatch(channelId, sharedNow());
		else playWatch(channelId, sharedNow());
	}

	function sendSeek(sec: number): void {
		if (!channelId || !canControl) return;
		seekWatch(channelId, sec);
	}

	function onPull(event: Event): void {
		pullSec = Number((event.currentTarget as HTMLInputElement).value);
		shownSec = pullSec;
	}

	function onRelease(): void {
		pulling = false;
		sendSeek(pullSec);
	}

	function onArrow(event: KeyboardEvent): void {
		if (!canControl) return;
		if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
		event.preventDefault();
		arrowTarget = (pulling ? pullSec : sharedNow()) + (event.key === 'ArrowRight' ? 5 : -5);
		pullSec = Math.max(0, arrowTarget);
		shownSec = pullSec;
		if (arrowTimer) clearTimeout(arrowTimer);
		arrowTimer = setTimeout(() => sendSeek(pullSec), 250);
	}

	function besideChat(): void {
		watchPlayerOwner.set('panel');
		openRightPanel('watch');
		selectWorkspaceView('messages');
	}

	function bringHere(): void {
		watchPlayerOwner.set(mine);
		destroyPlayer();
	}

	function leave(): void {
		if (!channelId) return;
		leaveWatch(channelId);
		if (!compact) watchViewOpen.set(false);
	}

	async function fullScreen(): Promise<void> {
		try {
			if (document.fullscreenElement) await document.exitFullscreen();
			else await stageBox?.requestFullscreen();
		} catch {
			/* refused */
		}
	}

	function toggleCaptions(): void {
		captions = !captions;
		destroyPlayer();
	}

	onMount(() => {
		watchPlayerOwner.update((current) => current ?? mine);
		if (compact && channelId && !joined && (room?.videoId || notice?.running)) joinWatch(channelId);
		tick = setInterval(() => {
			shownSec = pulling ? pullSec : sharedNow();
			syncPlayer();
			try {
				const now = Number(player?.getCurrentTime?.() ?? 0);
				if (now === lastPlayerSec && room?.playing) {
					if (!stuckSince) stuckSince = Date.now();
				} else {
					lastPlayerSec = now;
				}
			} catch {
				/* gone */
			}
		}, 500);
	});
	onDestroy(() => {
		if (tick) clearInterval(tick);
		if (arrowTimer) clearTimeout(arrowTimer);
		destroyPlayer();
		const owner = $watchPlayerOwner;
		if (owner === mine) watchPlayerOwner.set(null);
		if (!compact && channelId && owner !== 'panel') leaveWatch(channelId);
	});

	$effect(() => {
		if (joined && room?.videoId && playerHost && holdsPlayer) void mountPlayer();
		if (!joined || !room?.videoId) destroyPlayer();
	});
	$effect(() => {
		room;
		syncPlayer();
	});
</script>

<div class="watch" class:watch--compact={compact} data-watch-view>
	{#if !channelId}
		<p class="watch-empty">{$_('watch.pick_channel')}</p>
	{:else if owner && owner !== mine}
		<div class="watch-join">
			<p class="watch-lead">{owner === 'panel' ? $_('watch.plays_in_panel') : $_('watch.plays_on_stage')}</p>
			<button type="button" class="w-btn" onclick={bringHere}>{$_('watch.bring_here')}</button>
		</div>
	{:else if !joined}
		<div class="watch-join">
			<p class="watch-kicker">{$_('places.watch')}</p>
			{#if running}
				<h2 class="watch-title">{runningTitle || $_('watch.nothing_yet')}</h2>
				<p class="watch-lead">{$_('watch.started_by', { values: { name: nameOf(room?.starterUserId || notice?.startedById, room?.starterName || notice?.startedBy) } })} · {peopleWord(room?.viewers?.length ?? notice?.viewerCount ?? 0)}</p>
				<p class="watch-lead">{$_('watch.join_lead')}</p>
				<button type="button" class="w-btn" onclick={join}>{$_('watch.join')}</button>
			{:else}
				<h2 class="watch-title">{$_('watch.nothing_yet')}</h2>
				<form class="watch-add" onsubmit={(e) => { e.preventDefault(); void addPaste(true); }}>
					<input class="w-field" bind:value={paste} placeholder={$_('watch.paste')} />
					<button type="submit" class="w-btn">{$_('watch.start')}</button>
				</form>
				{#if pasteError}<p class="watch-error" role="alert">{pasteError}</p>{/if}
			{/if}
		</div>
	{:else}
		<div class="watch-stage" bind:this={stageBox}>
			<div class="watch-main">
			<div class="watch-player">
				{#if room?.videoId && embedsBlocked()}
					<EmbedNotice name="YouTube" href={`https://www.youtube.com/watch?v=${room.videoId}&t=${Math.floor(sharedNow())}s`} />
				{:else if scriptFailed}
					<div class="watch-idle">
						<p>{$_('watch.script_failed')}</p>
						<button type="button" class="w-btn w-btn--sm" onclick={() => { scriptFailed = false; void mountPlayer(); }}>{$_('watch.try_again')}</button>
						{#if room?.videoId}<a class="w-btn w-btn--sm w-btn--quiet" href={`https://www.youtube.com/watch?v=${room.videoId}`} target="_blank" rel="noreferrer">{$_('watch.open_youtube')}</a>{/if}
					</div>
				{:else if videoFailed}
					<div class="watch-idle">
						<p>{$_('watch.video_failed')}</p>
						{#if room?.videoId}<a class="w-btn w-btn--sm w-btn--quiet" href={`https://www.youtube.com/watch?v=${room.videoId}`} target="_blank" rel="noreferrer">{$_('watch.open_youtube')}</a>{/if}
						<button type="button" class="w-btn w-btn--sm" disabled={!canControl} onclick={() => channelId && skipWatch(channelId)}>{$_('watch.skip')}</button>
					</div>
				{:else if room?.videoId}
					<div bind:this={playerHost} class="watch-host" aria-label={$_('watch.player')}></div>
				{:else}
					<div class="watch-idle">
						<p>{$_('watch.nothing_yet')}</p>
					</div>
				{/if}
				{#if soundBlocked}
					<button type="button" class="w-btn watch-sound" onclick={() => setVolume(volume || 80)}>{$_('watch.sound_on')}</button>
				{/if}
			</div>
			{#if room?.videoId}
				<div class="watch-bar">
					<button type="button" class="w-ibtn" disabled={!canControl} aria-label={room.playing ? $_('watch.pause') : $_('watch.play')} onclick={togglePlay}>
						<Icon name={room.playing ? 'pause' : 'play'} size={16} />
					</button>
					<label class="watch-seek">
						<span class="watch-seek__time">{formatSec(shownSec)} / {formatSec(durationSec)}</span>
						<input
							type="range"
							min="0"
							max={Math.max(durationSec, shownSec, 1)}
							step="0.1"
							value={shownSec}
							disabled={!canControl}
							aria-label={$_('watch.position')}
							onpointerdown={() => { pulling = true; }}
							oninput={onPull}
							onpointerup={onRelease}
							onchange={onRelease}
							onkeydown={onArrow}
						/>
					</label>
					<button type="button" class="w-ibtn" disabled={!canControl} aria-label={$_('watch.skip')} onclick={() => channelId && skipWatch(channelId)}><Icon name="chevRight" size={16} /></button>
					{#if iphone}
						<button type="button" class="w-ibtn" aria-label={volume === 0 ? $_('watch.sound_on') : $_('watch.sound_off')} onclick={() => setVolume(volume === 0 ? 80 : 0)}><Icon name="speaker" size={16} /></button>
					{:else}
						<label class="watch-volume">
							<span class="sr-only">{$_('watch.volume')}</span>
							<input type="range" min="0" max="100" value={volume} oninput={(e) => setVolume(Number((e.currentTarget as HTMLInputElement).value))} />
						</label>
					{/if}
					<button type="button" class="w-ibtn" aria-label={$_('watch.subtitles')} aria-pressed={captions} onclick={toggleCaptions}><Icon name="type" size={16} /></button>
					<button type="button" class="w-ibtn" aria-label={$_('watch.fullscreen')} onclick={() => void fullScreen()}><Icon name="windowMax" size={16} /></button>
					{#if !compact}
						<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={besideChat}>{$_('watch.beside')}</button>
					{/if}
					<details class="watch-who">
						<summary class="w-ibtn" aria-label={$_('watch.more')}>⋯</summary>
						<div class="watch-who__body">
							<p class="watch-kicker">{$_('watch.who_controls')}</p>
							<label><input type="radio" name="watch-mode" checked={room?.control === 'everybody'} onchange={() => channelId && modeWatch(channelId, 'everybody')} /> {$_('watch.everybody')}</label>
							<label><input type="radio" name="watch-mode" checked={room?.control === 'starter'} onchange={() => channelId && modeWatch(channelId, 'starter')} /> {$_('watch.starter')}</label>
							<label><input type="radio" name="watch-mode" checked={room?.control === 'vote'} onchange={() => channelId && modeWatch(channelId, 'vote')} /> {$_('watch.by_vote')}</label>
							<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={leave}>{$_('watch.leave')}</button>
						</div>
					</details>
				</div>
				{#if !canControl}
					<p class="watch-meta">{$_('watch.controls_it', { values: { name: nameOf(room.starterUserId, room.starterName) } })}</p>
				{/if}
				{#if slowLine}<p class="watch-meta" role="status">{$_('watch.slow_line')}</p>{/if}
			{/if}
			</div>
			<div class="watch-side">
				<div class="watch-now">
					<p class="watch-kicker">{$_('watch.now')}</p>
					<h2 class="watch-title">{room?.title || $_('watch.nothing_yet')}</h2>
					<p class="watch-meta">
						{$_('watch.started_by', { values: { name: nameOf(room?.starterUserId, room?.starterName) } })}
						· {peopleWord(room?.viewers?.length ?? 0)}
					</p>
					<div class="watch-faces">
						{#each room?.viewers ?? [] as viewer (viewer.userId)}
							<span class="watch-face" title={nameOf(viewer.userId, viewer.username)}>{nameOf(viewer.userId, viewer.username).slice(0, 1)}</span>
						{/each}
					</div>
				</div>
				{#if room?.vote}
					<div class="watch-vote">
						<p>{$_('watch.vote_line', { values: { action: room.vote.action, yes: room.vote.yes, needed: room.vote.needed } })}</p>
						<button type="button" class="w-btn w-btn--sm" onclick={() => channelId && voteWatch(channelId, true)}>{$_('watch.vote_yes')}</button>
						<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => channelId && voteWatch(channelId, false)}>{$_('watch.vote_no')}</button>
					</div>
				{/if}
				<form class="watch-add" onsubmit={(e) => { e.preventDefault(); void addPaste(false); }}>
					<input class="w-field" bind:value={paste} placeholder={$_('watch.paste')} />
					<button type="submit" class="w-btn w-btn--sm">{$_('watch.add')}</button>
				</form>
				{#if pasteError}<p class="watch-error" role="alert">{pasteError}</p>{/if}
				{#if errorText}<p class="watch-error" role="alert">{errorText}</p>{/if}
				<p class="watch-kicker">{$_('watch.up_next')}</p>
				<ol class="watch-queue">
					{#each room?.queue ?? [] as item, index (item.id)}
						<li>
							<span class="watch-queue__title">{item.title}</span>
							<span class="watch-queue__who">{nameOf(item.addedBy, item.addedByName)}</span>
							<span class="watch-queue__acts">
								<button type="button" class="w-ibtn w-ibtn--sm" disabled={index === 0} aria-label={$_('watch.move_up')} onclick={() => channelId && moveWatch(channelId, item.id, index - 1)}><Icon name="chevUp" size={14} /></button>
								<button type="button" class="w-ibtn w-ibtn--sm" disabled={index === (room?.queue.length ?? 1) - 1} aria-label={$_('watch.move_down')} onclick={() => channelId && moveWatch(channelId, item.id, index + 1)}><Icon name="chevDown" size={14} /></button>
								<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('watch.remove')} onclick={() => channelId && removeWatch(channelId, item.id)}><Icon name="x" size={14} /></button>
							</span>
						</li>
					{/each}
				</ol>
			</div>
		</div>
	{/if}
</div>
