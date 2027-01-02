<!--
	Watch: one YouTube video, everybody at the same second.
	The player loads only after Join. Volume is this device's.
-->
<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { currentChannel, currentUser } from '$lib/socket';
	import { embedsBlocked } from '$lib/desktopEmbeds';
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
		watchError,
		watchJoined,
		watchReceivedAt,
		writeWatchVolume
	} from '$lib/watchTogether';
	import { needsCatchUp, positionAt } from '$lib/watchClock';
	import { youtubeIdFrom } from '$lib/watchId';
	import { watchViewOpen } from '$lib/watchView';
	import { watchWord } from '$lib/watchCopy';
	import './WatchView.css';

	let { compact = false }: { compact?: boolean } = $props();

	let paste = $state('');
	let pasteError = $state('');
	let volume = $state(readWatchVolume());
	let soundBlocked = $state(false);
	let joinedHere = $state(false);
	let playerHost: HTMLDivElement | null = $state(null);
	let player: any = null;
	let playerReady = $state(false);
	let tick: ReturnType<typeof setInterval> | null = null;
	let suppressUntil = 0;
	let shownSec = $state(0);

	const channelId = $derived($currentChannel);
	const room = $derived($currentWatchRoom);
	const joined = $derived(Boolean(channelId && $watchJoined[channelId]));
	const me = $derived($currentUser?.id ?? '');
	const canControl = $derived.by(() => {
		if (!room || !joined) return false;
		if (room.control === 'starter') return room.starterUserId === me;
		return true;
	});

	function sharedNow(): number {
		if (!room || !channelId) return 0;
		return positionAt(
			{ positionSec: room.positionSec, atMs: room.atMs, playing: room.playing, serverTimeMs: room.serverTimeMs },
			Date.now(),
			$watchReceivedAt[channelId] ?? Date.now()
		);
	}

	async function loadApi(): Promise<void> {
		if (typeof window === 'undefined') return;
		const yt = (window as any).YT;
		if (yt?.Player) return;
		await new Promise<void>((resolve) => {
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
			const check = () => {
				if ((window as any).YT?.Player) {
					resolve();
					return true;
				}
				return false;
			};
			if (check()) return;
			const timer = setInterval(() => {
				if (check()) clearInterval(timer);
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

	async function mountPlayer(): Promise<void> {
		if (embedsBlocked() || !joined || !playerHost || !room?.videoId) return;
		await loadApi();
		if (!joined || !playerHost || !room?.videoId) return;
		if (player) {
			try {
				if (player.getVideoData?.()?.video_id !== room.videoId) {
					suppressUntil = Date.now() + 800;
					player.loadVideoById?.(room.videoId);
				}
			} catch {
				/* remount below */
			}
			return;
		}
		const YT = (window as any).YT;
		player = new YT.Player(playerHost, {
			videoId: room.videoId,
			host: 'https://www.youtube-nocookie.com',
			playerVars: { rel: 0, modestbranding: 1, playsinline: 1, origin: location.origin },
			events: {
				onReady: () => {
					playerReady = true;
					applyVolume();
					syncPlayer();
				},
				onStateChange: (event: { data: number }) => {
					if (Date.now() < suppressUntil || !room || !channelId) return;
					if (event.data === 0) endedWatch(channelId, room.videoId!);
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
	}

	function syncPlayer(): void {
		if (!playerReady || !player || !room) return;
		const want = sharedNow();
		shownSec = want;
		try {
			const here = Number(player.getCurrentTime?.() ?? 0);
			if (needsCatchUp(here, want)) {
				suppressUntil = Date.now() + 600;
				player.seekTo?.(want, true);
			}
			const state = player.getPlayerState?.();
			if (room.playing && state !== 1 && state !== 3) {
				suppressUntil = Date.now() + 600;
				const started = player.playVideo?.();
				if (started && typeof started.then === 'function') {
					started.catch(() => {
						soundBlocked = true;
						player.mute?.();
						player.playVideo?.();
					});
				}
			}
			if (!room.playing && state === 1) {
				suppressUntil = Date.now() + 600;
				player.pauseVideo?.();
			}
		} catch {
			/* player not ready */
		}
	}

	async function join(): Promise<void> {
		if (!channelId) return;
		joinWatch(channelId);
		joinedHere = true;
	}

	async function addPaste(): Promise<void> {
		pasteError = '';
		const id = youtubeIdFrom(paste);
		if (!id || !channelId) {
			pasteError = watchWord('bad_link');
			return;
		}
		const title = await titleForWatch(id);
		if (!joined) joinWatch(channelId);
		addWatch(channelId, id, title);
		paste = '';
	}

	function setVolume(next: number): void {
		volume = next;
		writeWatchVolume(next);
		applyVolume();
		if (next > 0) soundBlocked = false;
	}

	onMount(() => {
		tick = setInterval(() => {
			shownSec = sharedNow();
			syncPlayer();
		}, 400);
	});
	onDestroy(() => {
		if (tick) clearInterval(tick);
		destroyPlayer();
	});

	$effect(() => {
		if (joined && room?.videoId && playerHost) void mountPlayer();
		if (!joined) destroyPlayer();
	});
	$effect(() => {
		room;
		syncPlayer();
	});
</script>

<div class="watch" class:watch--compact={compact} data-watch-view>
	{#if !channelId}
		<p class="watch-empty">{watchWord('pick_channel')}</p>
	{:else if !joined}
		<div class="watch-join">
			<p class="watch-kicker">{$_('places.watch')}</p>
			<h2 class="watch-title">{room?.title || watchWord('nothing_yet')}</h2>
			<p class="watch-lead">{watchWord('join_lead')}</p>
			<button type="button" class="w-btn" onclick={join}>{watchWord('join')}</button>
		</div>
	{:else}
		<div class="watch-stage">
			<div class="watch-player">
				{#if room?.videoId && embedsBlocked()}
					<EmbedNotice name="YouTube" href={`https://www.youtube.com/watch?v=${room.videoId}&t=${Math.floor(sharedNow())}s`} />
				{:else if room?.videoId}
					<div bind:this={playerHost} class="watch-host" aria-label={watchWord('player')}></div>
				{:else}
					<div class="watch-idle">
						<p>{watchWord('nothing_yet')}</p>
					</div>
				{/if}
				{#if soundBlocked}
					<button type="button" class="w-btn watch-sound" onclick={() => setVolume(volume || 80)}>{watchWord('sound_on')}</button>
				{/if}
			</div>
			<div class="watch-side">
				<div class="watch-now">
					<p class="watch-kicker">{watchWord('now')}</p>
					<h2 class="watch-title">{room?.title || watchWord('nothing_yet')}</h2>
					<p class="watch-meta">
						{Math.floor(shownSec / 60)}:{String(Math.floor(shownSec % 60)).padStart(2, '0')}
						· {watchWord('people', { n: room?.viewers?.length ?? 0 })}
					</p>
				</div>
				<div class="watch-controls">
					<button type="button" class="w-btn w-btn--sm" disabled={!canControl || room?.control === 'vote'} onclick={() => (room?.playing ? pauseWatch(channelId, sharedNow()) : playWatch(channelId, sharedNow()))}>
						{room?.playing ? watchWord('pause') : watchWord('play')}
					</button>
					<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={!canControl || room?.control === 'vote'} onclick={() => skipWatch(channelId)}>{watchWord('skip')}</button>
					{#if room?.control === 'vote'}
						<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => pauseWatch(channelId, sharedNow())}>{watchWord('ask_pause')}</button>
					{/if}
				</div>
				{#if room?.vote}
					<div class="watch-vote">
						<p>{watchWord('vote_line', { action: room.vote.action, yes: room.vote.yes, needed: room.vote.needed })}</p>
						<button type="button" class="w-btn w-btn--sm" onclick={() => voteWatch(channelId, true)}>{watchWord('vote_yes')}</button>
						<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => voteWatch(channelId, false)}>{watchWord('vote_no')}</button>
					</div>
				{/if}
				<label class="watch-volume">
					<span>{watchWord('volume')}</span>
					<input type="range" min="0" max="100" value={volume} oninput={(e) => setVolume(Number((e.currentTarget as HTMLInputElement).value))} />
				</label>
				<details class="watch-who">
					<summary class="w-disclosure">{watchWord('who_controls')}</summary>
					<div class="watch-who__body">
						<label><input type="radio" name="watch-mode" checked={room?.control === 'everybody'} onchange={() => modeWatch(channelId, 'everybody')} /> {watchWord('everybody')}</label>
						<label><input type="radio" name="watch-mode" checked={room?.control === 'starter'} onchange={() => modeWatch(channelId, 'starter')} /> {watchWord('starter')}</label>
						<label><input type="radio" name="watch-mode" checked={room?.control === 'vote'} onchange={() => modeWatch(channelId, 'vote')} /> {watchWord('by_vote')}</label>
					</div>
				</details>
				<form class="watch-add" onsubmit={(e) => { e.preventDefault(); void addPaste(); }}>
					<input class="w-field" bind:value={paste} placeholder={watchWord('paste')} />
					<button type="submit" class="w-btn w-btn--sm">{watchWord('add')}</button>
				</form>
				{#if pasteError}<p class="watch-error" role="alert">{pasteError}</p>{/if}
				{#if $watchError}<p class="watch-error" role="alert">{$watchError}</p>{/if}
				<ol class="watch-queue">
					{#each room?.queue ?? [] as item, index (item.id)}
						<li>
							<span class="watch-queue__title">{item.title}</span>
							<span class="watch-queue__who">{item.addedByName}</span>
							<span class="watch-queue__acts">
								<button type="button" class="w-ibtn w-ibtn--sm" disabled={index === 0} aria-label={watchWord('move_up')} onclick={() => moveWatch(channelId, item.id, index - 1)}><Icon name="chevUp" size={14} /></button>
								<button type="button" class="w-ibtn w-ibtn--sm" disabled={index === (room?.queue.length ?? 1) - 1} aria-label={watchWord('move_down')} onclick={() => moveWatch(channelId, item.id, index + 1)}><Icon name="chevDown" size={14} /></button>
								<button type="button" class="w-ibtn w-ibtn--sm" aria-label={watchWord('remove')} onclick={() => removeWatch(channelId, item.id)}><Icon name="x" size={14} /></button>
							</span>
						</li>
					{/each}
				</ol>
				<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => { leaveWatch(channelId); watchViewOpen.set(false); }}>{watchWord('leave')}</button>
			</div>
		</div>
	{/if}
</div>
