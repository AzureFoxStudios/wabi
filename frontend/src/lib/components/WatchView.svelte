<!--
	Watch together: one YouTube video, everybody at the same second. In the middle, or (`compact`)
	in the panel beside the chat. Nothing asks YouTube before somebody joins.
-->
<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { channels, currentChannel } from '$lib/channelStore';
	import { embedsBlocked } from '$lib/desktopEmbeds';
	import { isMobile } from '$lib/layoutStoreStates';
	import { currentUser } from '$lib/presenceIdentity';
	import { getUserByIdentityId, userLookup } from '$lib/userLookupStore';
	import { clockText, controls, type WatchControl } from '$lib/watchClock';
	import { createWatchPlayer, type WatchPlayer, type WatchPlayerView } from '$lib/watchPlayer';
	import { watchingChannel, watchKind, watchNotices, watchPlace } from '$lib/watchPresence';
	import {
		addWatch, besideChat, endedWatch, joinWatch, keepWatchVolume, leaveWatch, me, nameWatch, onStage, pressWatch,
		readWatchVolume, roomNow, viewOpened, voteWatch, watchRoom, watchSaid
	} from '$lib/watchTogether';
	import type { MenuEntry } from './context-menu/ContextMenu.svelte';
	import EmbedNotice from './EmbedNotice.svelte';
	import EmptyState from './ui/EmptyState.svelte';
	import LoadLine from './ui/LoadLine.svelte';
	import WatchAdd from './WatchAdd.svelte';
	import WatchBar from './WatchBar.svelte';
	import WatchFaces from './WatchFaces.svelte';
	import WatchQueue from './WatchQueue.svelte';
	import './WatchView.css';

	let { compact = false }: { compact?: boolean } = $props();

	const place = $derived(compact ? 'panel' : 'stage');
	// The middle belongs to the channel that is open. The panel stays with what it plays.
	const channelId = $derived(compact ? ($watchingChannel ?? $currentChannel) : $currentChannel);
	const channel = $derived($channels.find((one) => one.id === channelId));
	const room = $derived($watchRoom?.channelId === channelId ? $watchRoom : null);
	const notice = $derived($watchNotices[channelId] ?? null);
	const now = $derived(room?.current ?? null);
	const here = $derived($watchPlace === place);
	const who = $derived($currentUser ? me() : '');
	const staff = $derived(['owner', 'admin', 'mod'].includes($currentUser?.highestRole ?? ''));
	const byVote = $derived(room?.control === 'vote');
	const mayPress = $derived(Boolean(room && (byVote || controls(room, who))));
	const title = $derived(now?.title || $_('watch.a_video'));
	const wrong = $derived($watchSaid?.channelId === channelId ? $_(`watch.err_${$watchSaid.code}`) : '');
	const inBrowser = embedsBlocked();

	let box = $state<HTMLElement | null>(null);
	let seat = $state<HTMLElement | null>(null);
	let player = $state.raw<WatchPlayer | null>(null);
	let seen = $state<WatchPlayerView>({ trouble: null, muted: false, slow: false, live: false, duration: 0 });
	let at = $state(0);
	let volume = $state(readWatchVolume());
	let subtitles = $state(false);
	let full = $state<boolean | null>(typeof document !== 'undefined' && document.fullscreenEnabled ? false : null);
	/** The question this person answered already. */
	let answered = $state<number | null>(null);

	const nameOf = (id: string | null | undefined, fallback = ''): string =>
		getUserByIdentityId(id ?? undefined, $userLookup)?.username || fallback || $_('watch.someone');
	const people = (n: number): string => (n === 1 ? $_('watch.one_person') : $_('watch.n_people', { values: { n } }));
	const onYouTube = (videoId: string, second = 0): string => `https://www.youtube.com/watch?v=${videoId}${second > 1 ? `&t=${Math.floor(second)}s` : ''}`;

	const asked = $derived.by(() => {
		const vote = room?.vote;
		if (!vote) return '';
		const name = nameOf(vote.by, vote.byName);
		if (vote.action === 'mode') return $_(`watch.wants_${vote.mode}`, { values: { name } });
		return $_(`watch.wants_${vote.action}`, { values: { name, time: clockText(vote.positionSec ?? 0) } });
	});

	const menu = $derived.by<MenuEntry[]>(() => {
		if (!room) return [];
		const mayChange = staff || room.hostId === who || byVote;
		const starterHere = room.viewers.some((one) => one.userId === room.starterId);
		const way = (mode: WatchControl, label: string): MenuEntry => ({
			id: mode, label, role: 'menuitemradio', checked: room.control === mode, keepCase: true,
			disabled: !mayChange || (mode === 'starter' && !starterHere), onSelect: () => pressWatch('mode', { mode })
		});
		return [
			{ id: 'who', type: 'kicker', label: $_('watch.who_controls') },
			way('everybody', $_('watch.everybody')),
			way('starter', room.starterId ? nameOf(room.starterId, room.starterName) : $_('watch.starter')),
			way('vote', $_('watch.by_vote')),
			{ id: 'sep', type: 'separator', label: '' },
			...(now ? [{ id: 'youtube', label: $_('watch.open_youtube'), icon: 'externalLink' as const, onSelect: () => void window.open(onYouTube(now.videoId, roomNow().at), '_blank', 'noopener,noreferrer') }] : []),
			{ id: 'leave', label: $_('watch.leave'), icon: 'x', onSelect: leaveWatch }
		];
	});

	onMount(() => {
		const closed = viewOpened(compact ? 'panel' : 'stage');
		const clock = setInterval(() => (at = roomNow().at), 250);
		const screen = () => (full = full === null ? null : document.fullscreenElement === box && box !== null);
		document.addEventListener('fullscreenchange', screen);
		return () => {
			closed();
			clearInterval(clock);
			document.removeEventListener('fullscreenchange', screen);
		};
	});

	// A player as long as there is a place for it.
	$effect(() => {
		if (!seat) return;
		const made = untrack(() => createWatchPlayer({
			box: seat!,
			lang: ($currentLocale || 'en').slice(0, 2),
			volume,
			subtitles,
			room: roomNow,
			onview: (view) => (seen = view),
			onpress: press,
			onended: (entry) => endedWatch(entry.id),
			ontitle: nameWatch
		}));
		player = made;
		return () => {
			made.destroy();
			player = null;
		};
	});
	$effect(() => player?.show(now ? { id: now.id, videoId: now.videoId } : null));
	const moved = $derived(room ? `${room.positionSec} ${room.atMs} ${room.playing}` : '');
	$effect(() => {
		if (moved) player?.moved();
		at = untrack(() => roomNow().at);
	});

	function press(action: 'play' | 'pause' | 'skip', second?: number): void {
		if (!mayPress) return;
		// Paused where this person saw it; it goes on from where the room stands.
		pressWatch(action, action === 'pause' ? { positionSec: second ?? roomNow().at } : {});
	}
	function setVolume(next: number): void {
		volume = next;
		keepWatchVolume(next);
		player?.setVolume(next);
	}
	function toggleSubtitles(): void {
		subtitles = !subtitles;
		player?.setSubtitles(subtitles);
	}
	function toggleFull(): void {
		const done = document.fullscreenElement ? document.exitFullscreen() : box?.requestFullscreen();
		done?.catch(() => { /* The browser said no; the button still says what it does. */ });
	}
	function join(): void {
		watchPlace.set(compact ? 'panel' : 'stage');
		void joinWatch(channelId);
	}
	async function start(videoId: string): Promise<void> {
		watchPlace.set(compact ? 'panel' : 'stage');
		if (await joinWatch(channelId)) addWatch(videoId);
	}
	function answer(yes: boolean): void {
		if (!room?.vote) return;
		answered = room.vote.id;
		voteWatch(room.vote.id, yes);
	}
</script>

<div class={['watch', compact && 'watch--panel']} data-watch-view={place}>
	{#if !channelId || (!room && !watchKind(channel?.type))}
		<div class="watch-middle"><EmptyState icon="watch" title={$_('watch.not_here')} text={$_('watch.not_here_text')} /></div>
	{:else if room && !here}
		<div class="watch-middle">
			<EmptyState icon="watch" title={$watchPlace === 'panel' ? $_('watch.plays_in_panel') : $_('watch.plays_on_stage')} text={now ? title : undefined}
				action={$_('watch.bring_here')} onaction={compact ? besideChat : onStage} />
		</div>
	{:else if $watchingChannel === channelId && !room}
		<LoadLine label={$_('watch.joining')} />
	{:else if room && now}
		<div class="watch-page">
			<div class="watch-box" bind:this={box}>
				<div class="watch-video">
					{#if inBrowser}
						<div class="watch-video__word"><EmbedNotice name="YouTube" href={onYouTube(now.videoId, at)} /></div>
					{:else}
						<div class="watch-video__seat" bind:this={seat} hidden={seen.trouble !== null}></div>
						{#if seen.trouble}
							<div class="watch-video__word">
								<p role="alert">{seen.trouble === 'script' ? $_('watch.script_failed') : $_('watch.video_failed')}</p>
								<div class="watch-row">
									{#if seen.trouble === 'script'}
										<button type="button" class="w-btn w-btn--sm" onclick={() => player?.retry()}>{$_('watch.try_again')}</button>
									{:else if mayPress}
										<button type="button" class="w-btn w-btn--sm" onclick={() => press('skip')}>{$_('watch.skip')}</button>
									{/if}
									<a class="w-btn w-btn--sm w-btn--quiet" href={onYouTube(now.videoId, at)} target="_blank" rel="noopener noreferrer">{$_('watch.open_youtube')}</a>
								</div>
							</div>
						{/if}
					{/if}
				</div>
				<WatchBar {room} {at} duration={seen.duration} live={seen.live} {mayPress} plays={!inBrowser && !seen.trouble} {volume} muted={seen.muted} {subtitles} {full} {menu}
					onpress={press} onseek={(second) => pressWatch('seek', { positionSec: second })} onvolume={setVolume} onsubtitles={toggleSubtitles} onfull={toggleFull}
					onbeside={compact || $isMobile || full ? undefined : besideChat} />
				{#if room.vote}
					<div class="watch-vote" role="status">
						<p>{asked} <span class="watch-vote__count">{$_('watch.vote_count', { values: { yes: room.vote.yes, needed: room.vote.needed } })}</span></p>
						{#if room.vote.by !== who && answered !== room.vote.id}
							<div class="watch-row">
								<button type="button" class="w-btn w-btn--sm w-btn--primary" onclick={() => answer(true)}>{$_('watch.vote_yes')}</button>
								<button type="button" class="w-btn w-btn--sm" onclick={() => answer(false)}>{$_('watch.vote_no')}</button>
							</div>
						{/if}
					</div>
				{/if}
				{#if wrong}
					<p class="watch-word watch-word--wrong" role="alert">{wrong}</p>
				{:else if seen.muted}
					<div class="watch-word watch-row" role="status"><span>{$_('watch.muted')}</span><button type="button" class="w-btn w-btn--sm w-btn--primary" onclick={() => setVolume(volume || 80)}>{$_('watch.sound_on')}</button></div>
				{:else if seen.slow}
					<p class="watch-word" role="status">{$_('watch.slow_line')}</p>
				{:else if !mayPress}
					<p class="watch-word">{$_('watch.controls_it', { values: { name: nameOf(room.starterId, room.starterName) } })}</p>
				{:else if byVote && !room.vote}
					<p class="watch-word">{$_('watch.by_vote_word')}</p>
				{/if}
			</div>
			<div class="watch-about">
				<h2 class="watch-title">{title}</h2>
				<p class="watch-meta">
					{$_('watch.started_by', { values: { name: nameOf(room.starterId, room.starterName) } })} · {people(room.viewers.length)}{#if compact && channel && channelId !== $currentChannel}&nbsp;· #{channel.name}{/if}
				</p>
				<WatchFaces people={room.viewers} />
			</div>
			<div class="watch-side">
				<WatchAdd label={$_('watch.add')} onadd={addWatch} />
				<h3 class="w-kicker">{$_('watch.up_next')}</h3>
				<WatchQueue queue={room.queue} me={who} {staff} mayMove={staff || room.control !== 'starter' || room.starterId === who} />
			</div>
		</div>
	{:else if !room && notice?.running}
		<div class="watch-middle">
			<EmptyState icon="watch" title={notice.title || $_('watch.a_video')}>
				{$_('watch.started_by', { values: { name: nameOf(notice.userId, notice.name) } })} · {people(notice.viewerCount)}. {$_('watch.join_lead')}
				{#snippet actions()}
					<button type="button" class="w-btn w-btn--primary" onclick={join}>{$_('watch.join')}</button>
				{/snippet}
			</EmptyState>
			{#if wrong}<p class="watch-word watch-word--wrong" role="alert">{wrong}</p>{/if}
		</div>
	{:else}
		<div class="watch-middle">
			<EmptyState icon="watch" title={$_('watch.nothing_yet')} text={$_('watch.nothing_yet_text')}>
				{#snippet actions()}
					<WatchAdd primary label={$_('watch.start')} onadd={start} />
					{#if wrong}<p class="watch-word watch-word--wrong" role="alert">{wrong}</p>{/if}
					{#if room && room.viewers.length > 1}<WatchFaces people={room.viewers} />{/if}
				{/snippet}
			</EmptyState>
		</div>
	{/if}
</div>
