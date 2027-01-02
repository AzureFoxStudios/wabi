/**
 * YouTube's player in a box of ours: fetched only after somebody joined, kept in step with the
 * room (watchSteer.ts), and thrown away with everything it put on the page.
 */
import { createSteer, YT, type Order, type RoomNow, type Steer } from './watchSteer';

/** What the view says about it. `script`: YouTube doesn't load here. `video`: this one can't be played. */
export type WatchPlayerView = { trouble: 'script' | 'video' | null; muted: boolean; slow: boolean; live: boolean; duration: number };
export type WatchEntry = { id: string; videoId: string };

type Options = {
	box: HTMLElement;
	lang: string;
	volume: number;
	subtitles: boolean;
	/** The second everybody is at. */
	room: () => RoomNow;
	onview: (view: WatchPlayerView) => void;
	/** Somebody pressed on the video itself. */
	onpress: (action: 'play' | 'pause', at: number) => void;
	onended: (entry: WatchEntry) => void;
	ontitle: (entry: WatchEntry, title: string) => void;
};

/** The few things used of YouTube's IFrame API. */
type YouTubePlayer = {
	playVideo(): void;
	pauseVideo(): void;
	seekTo(seconds: number, allowSeekAhead: boolean): void;
	setPlaybackRate(rate: number): void;
	setVolume(volume: number): void;
	mute(): void;
	unMute(): void;
	getPlayerState(): number;
	getCurrentTime(): number;
	getDuration(): number;
	getVideoData?(): { video_id?: string; title?: string } | undefined;
	loadVideoById(video: { videoId: string; startSeconds?: number }): void;
	cueVideoById(video: { videoId: string; startSeconds?: number }): void;
	getIframe(): HTMLIFrameElement;
	destroy(): void;
};
type YouTubeApi = { Player: new (frame: HTMLIFrameElement, options: Record<string, unknown>) => YouTubePlayer };
type YouTubeWindow = { YT?: Partial<YouTubeApi>; YTConfig?: unknown; onYouTubeIframeAPIReady?: () => void };

const PLAYER_HOST = 'https://www.youtube-nocookie.com';
const PATIENCE_MS = 15_000;
const TICK_MS = 500;
/** YouTube's number for a player that stumbled; the others are about the video. */
const STUMBLED = 5;
let fetching: Promise<YouTubeApi> | null = null;
let tries = 0;

/** YouTube's own script, once. When it doesn't come, nothing of it stays, so "Try again" really does. */
function youTube(): Promise<YouTubeApi> {
	const page = window as unknown as YouTubeWindow;
	if (page.YT?.Player) return Promise.resolve(page.YT as YouTubeApi);
	fetching ??= new Promise<YouTubeApi>((resolve, reject) => {
		const script = document.createElement('script');
		const giveUp = () => {
			clearTimeout(timer);
			script.remove();
			delete page.YT;
			delete page.YTConfig;
			delete page.onYouTubeIframeAPIReady;
			fetching = null;
			reject(new Error('YouTube did not load'));
		};
		const timer = setTimeout(giveUp, PATIENCE_MS);
		page.onYouTubeIframeAPIReady = () => {
			clearTimeout(timer);
			resolve(page.YT as YouTubeApi);
		};
		script.onerror = giveUp;
		// Another address each time: asked for the same one, the browser would only wait for the request that hangs.
		script.src = `https://www.youtube.com/iframe_api${tries++ ? `?again=${tries}` : ''}`;
		document.head.append(script);
	});
	return fetching;
}

export function createWatchPlayer(options: Options) {
	let entry: WatchEntry | null = null;
	let player: YouTubePlayer | null = null;
	let ready = false;
	let steer: Steer = createSteer();
	let { volume, subtitles } = options;
	let trouble: WatchPlayerView['trouble'] = null;
	/** The browser wants a click before there is sound, so it runs without. */
	let muted = false;
	let duration = 0;
	let named = false;
	let endedAt = 0;
	let stumbledAt = 0;
	/** Until then a change of the player is the answer to an order of ours, not a press. */
	let ownUntil = 0;
	/** What the player was doing when it was last looked at, or when it last said so: whichever comes first. */
	let known = -1;
	/** Somebody pressed on the video: the room's answer is on its way. */
	let heldUntil = 0;
	/** Counts the players made, so that one that comes too late is dropped. */
	let turn = 0;
	let late: ReturnType<typeof setTimeout> | undefined;
	let said = '';

	function say(): void {
		const view: WatchPlayerView = { trouble, muted, slow: !trouble && !muted && steer.slow, live: steer.live, duration: steer.live ? 0 : duration };
		const text = JSON.stringify(view);
		if (text === said) return;
		said = text;
		options.onview(view);
	}

	const inSight = () => document.visibilityState === 'visible';
	const ours = (ms = 1_000) => (ownUntil = Math.max(ownUntil, Date.now() + ms));

	function applyVolume(): void {
		if (!player || !ready) return;
		player.setVolume(volume);
		if (muted || volume === 0) player.mute();
		else player.unMute();
	}

	/** Runs without sound until somebody presses "Sound on". */
	function goMuted(): void {
		if (muted || !player) return;
		muted = true;
		ours();
		player.mute();
		player.playVideo();
	}

	function carryOut(order: Order): void {
		if (!player) return;
		if (order.play || order.pause || order.seek !== undefined) ours();
		if (order.rate !== undefined) player.setPlaybackRate(order.rate);
		if (order.seek !== undefined) player.seekTo(order.seek, true);
		if (order.pause) player.pauseVideo();
		if (order.play) player.playVideo();
	}

	function saysEnded(): void {
		if (!entry || Date.now() - endedAt < 5_000) return;
		endedAt = Date.now();
		options.onended(entry);
	}

	function look(): void {
		if (!player || !ready || !entry || trouble) return;
		const now = Date.now();
		const here = { state: player.getPlayerState(), at: player.getCurrentTime() || 0, duration: player.getDuration() || 0 };
		duration = here.duration;
		if (!named) {
			const data = player.getVideoData?.();
			if (data?.video_id === entry.videoId && data.title) {
				named = true;
				options.ontitle(entry, data.title);
			}
		}
		noticed(here.state);
		if (here.state === YT.ended) saysEnded();
		if (now >= heldUntil) carryOut(steer.step(now, here, options.room(), inSight()));
		if (steer.standsStill(now)) goMuted();
		say();
	}

	/** A press on the video itself. Seen too late, it would look like a stop nobody meant, and be undone. */
	function noticed(state: number): void {
		if (!player || state === known) return;
		known = state;
		const byHand = inSight() && document.activeElement === player.getIframe() && Date.now() > ownUntil;
		const playing = options.room().playing;
		if (byHand && ((state === YT.paused && playing) || (state === YT.playing && !playing))) {
			heldUntil = Date.now() + 1_500;
			options.onpress(playing ? 'pause' : 'play', player.getCurrentTime());
		}
	}

	function clear(): void {
		turn += 1;
		clearTimeout(late);
		ready = false;
		known = -1;
		try {
			player?.destroy();
		} catch {
			/* It took itself off the page already. */
		}
		player = null;
		options.box.replaceChildren();
	}

	function begin(): void {
		steer = createSteer();
		duration = 0;
		named = false;
		endedAt = 0;
		heldUntil = 0;
		trouble = null;
	}

	async function make(): Promise<void> {
		clear();
		begin();
		say();
		const mine = turn;
		const failed = () => {
			if (mine !== turn) return;
			clear();
			trouble = 'script';
			say();
		};
		const api = await youTube().catch(() => null);
		if (mine !== turn || !entry) return;
		if (!api) return failed();
		// A frame of our own, and none of Svelte's: left to YouTube's script, it would tell YouTube the whole
		// address of this page, with the channel in it. Like this it hears only which server asks.
		const made = entry;
		const frame = document.createElement('iframe');
		frame.title = 'YouTube';
		frame.allow = 'autoplay; encrypted-media; picture-in-picture';
		frame.referrerPolicy = 'origin';
		frame.src = `${PLAYER_HOST}/embed/${made.videoId}?${new URLSearchParams({
			enablejsapi: '1',
			controls: '0',
			disablekb: '1',
			rel: '0',
			playsinline: '1',
			fs: '0',
			hl: options.lang,
			start: String(Math.floor(options.room().at)),
			origin: location.origin,
			...(subtitles ? { cc_load_policy: '1', cc_lang_pref: options.lang } : {})
		})}`;
		options.box.replaceChildren(frame);
		late = setTimeout(failed, PATIENCE_MS);
		player = new api.Player(frame, {
			host: PLAYER_HOST,
			events: {
				onReady: () => {
					if (mine !== turn) return;
					clearTimeout(late);
					ready = true;
					applyVolume();
					// The next one may have begun while this one loaded.
					if (entry && entry.id !== made.id) play();
					look();
				},
				onStateChange: (event: { data: number }) => {
					if (mine !== turn || !entry) return;
					noticed(event.data);
					if (event.data === YT.ended) look();
				},
				onAutoplayBlocked: () => {
					if (mine === turn) goMuted();
				},
				onError: (event: { data: number }) => {
					if (mine !== turn) return;
					clearTimeout(late);
					if (event.data === STUMBLED) {
						// Once a minute it gets up by itself.
						if (Date.now() - stumbledAt < 60_000) return failed();
						stumbledAt = Date.now();
						return void make();
					}
					trouble = 'video';
					say();
				}
			}
		});
	}

	/** Another video in the player that is there: it keeps the browser's yes to sound. */
	function play(): void {
		if (!player || !entry) return;
		begin();
		ours(2_000);
		const { at, playing } = options.room();
		const video = { videoId: entry.videoId, startSeconds: at };
		player.setPlaybackRate(1);
		if (playing) player.loadVideoById(video);
		else player.cueVideoById(video);
		say();
	}

	const timer = setInterval(look, TICK_MS);
	const seen = () => {
		if (!inSight()) return;
		steer.hurry();
		look();
	};
	document.addEventListener('visibilitychange', seen);

	return {
		/** What the room shows now; null when nothing plays. */
		show(next: WatchEntry | null): void {
			if (next?.id === entry?.id) return;
			entry = next ? { id: next.id, videoId: next.videoId } : null;
			if (!entry) {
				clear();
				begin();
				say();
			} else if (player && ready) play();
			// One that is still coming takes the newest as soon as it is there.
			else if (!player || trouble) void make();
		},
		/** Somebody played, paused or jumped. */
		moved(): void {
			heldUntil = 0;
			steer.hurry();
			look();
		},
		setVolume(next: number): void {
			volume = next;
			if (next > 0) muted = false;
			applyVolume();
			say();
		},
		/** YouTube takes the wish for subtitles only when a player is made. */
		setSubtitles(on: boolean): void {
			subtitles = on;
			if (entry) void make();
		},
		retry(): void {
			if (entry) void make();
		},
		destroy(): void {
			clearInterval(timer);
			document.removeEventListener('visibilitychange', seen);
			entry = null;
			clear();
		}
	};
}
export type WatchPlayer = ReturnType<typeof createWatchPlayer>;
