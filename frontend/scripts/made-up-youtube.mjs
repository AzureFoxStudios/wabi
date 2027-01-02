// A YouTube for browser checks. It gets onto the page the way the real one does: through its own script
// address, and as a real frame from another address. It loads, stutters, refuses and starts again like the
// real player, as far as Wabi uses it. Nothing here ever asks YouTube.
//
// In the page: `__yt.players` (one that was thrown away is gone from it), `__yt.calls` (what Wabi asked of
// it), `__yt.set` (how this "line" behaves, can be changed while it runs). `settings` is that from the start:
//   loadMs, jumpMs   how long the first loading and every jump take
//   tellsAfterMs     how much later than it does something it says so
//   blocked          '' | 'event' | 'silent': the browser wants a click before there is sound, and says so or not
export const VIDEOS = {
	nightwalk01: { title: 'Night walk through the old town, no talking', length: 1470, sky: ['#141b3c', '#5a3a6e', '#e0876a'], land: '#0c1020' },
	mountains02: { title: 'Three days over the pass', length: 754, sky: ['#7fb4d8', '#cfe5ee', '#f6ecd8'], land: '#2f4a3c' },
	kitchen0003: { title: 'One pot, six people: a very long title that has to end somewhere, because nobody reads all of it', length: 1122, sky: ['#f2c879', '#e99a5b', '#c96a4a'], land: '#5b2a22' },
	short000004: { title: 'Twelve seconds of rain', length: 12, sky: ['#5f6f7c', '#8b9aa5', '#b9c3c8'], land: '#3a454d' },
	forbidden05: { title: 'Only on YouTube itself', length: 300, error: 150, sky: ['#333', '#444', '#555'], land: '#222' }
};
export const linkTo = (id) => `https://www.youtube.com/watch?v=${id}`;

function inThePage(videos) {
	const set = Object.assign({ loadMs: 200, jumpMs: 200, tellsAfterMs: 0, blocked: '' }, window.__ytSettings);
	const yt = (window.__yt = { set, players: [], calls: [], made: 0 });
	class Player {
		constructor(frame, options) {
			const address = new URL(frame.src);
			this.events = options.events;
			this.id = address.pathname.split('/').pop();
			this.state = -1;
			this.at = Number(address.searchParams.get('start') ?? 0);
			this.since = performance.now();
			this.rate = 1;
			this.silent = false;
			this.loaded = false;
			this.frame = frame;
			this.pressed = (event) => event.source === this.frame.contentWindow && event.data === 'made-up-press' && this.byHand();
			window.addEventListener('message', this.pressed);
			this.frame.onload = () => this.later(set.loadMs, () => {
				this.state = 5;
				this.events.onReady({ target: this });
				if (videos[this.id].error) this.fail();
			});
			yt.made += 1;
			yt.players.push(this);
			// The real one ends by itself too.
			this.clock = setInterval(() => this.state === 1 && this.getCurrentTime() >= videos[this.id].length && this.turn(0), 50);
		}
		later(ms, then) { clearTimeout(this.timer); this.timer = setTimeout(then, ms); }
		turn(state) {
			this.at = this.getCurrentTime();
			this.since = performance.now();
			if (this.state === state) return;
			this.state = state;
			setTimeout(() => this.events.onStateChange({ data: state, target: this }), set.tellsAfterMs);
		}
		fail() { this.later(50, () => { this.turn(-1); this.events.onError({ data: videos[this.id].error }); }); }
		load(ms) { this.turn(3); this.later(ms, () => { this.loaded = true; this.turn(1); }); }
		byHand() { yt.calls.push(['press by hand']); if (this.state === 1) this.turn(2); else this.load(50); }
		/** The phone or the line does something nobody asked for. */
		machinePauses() { this.turn(2); }
		stutter(ms) { this.load(ms); }
		/** What the real one says after it got nothing more from YouTube. */
		stumbles() { clearTimeout(this.timer); this.turn(-1); this.events.onError({ data: 5 }); }

		/** Unless the browser wants a click first, or there is nothing to play. */
		run(ms) {
			if (videos[this.id].error) return;
			if (!set.blocked || this.silent) return this.load(ms);
			if (set.blocked === 'event') setTimeout(() => this.events.onAutoplayBlocked?.({ target: this }), 30);
		}
		playVideo() {
			yt.calls.push(['playVideo']);
			if (this.state !== 1 && this.state !== 3) this.run(this.loaded ? 50 : set.loadMs);
		}
		pauseVideo() { yt.calls.push(['pauseVideo']); clearTimeout(this.timer); this.turn(2); }
		seekTo(at) {
			yt.calls.push(['seekTo', at]);
			this.at = at;
			this.since = performance.now();
			if (this.state !== 2) this.run(this.loaded ? set.jumpMs : Math.max(set.loadMs, set.jumpMs));
		}
		setPlaybackRate(rate) { yt.calls.push(['setPlaybackRate', rate]); this.at = this.getCurrentTime(); this.since = performance.now(); this.rate = rate; }
		setVolume(volume) { this.volume = volume; }
		mute() { this.silent = true; }
		unMute() { this.silent = false; }
		getPlayerState() { return this.state; }
		getCurrentTime() { return Math.min(videos[this.id].length, this.at + (this.state === 1 ? ((performance.now() - this.since) / 1000) * this.rate : 0)); }
		getDuration() { return this.loaded ? videos[this.id].length : 0; }
		getVideoData() { return this.loaded ? { video_id: this.id, title: videos[this.id].title } : { video_id: this.id, title: '' }; }
		other({ videoId, startSeconds = 0 }, play) {
			this.turn(-1);
			this.id = videoId;
			this.at = startSeconds;
			this.loaded = false;
			this.frame.contentWindow.postMessage({ madeUp: videoId }, '*');
			if (videos[videoId].error) return this.fail();
			if (play) this.load(set.loadMs);
			else this.turn(5);
		}
		loadVideoById(video) { yt.calls.push(['loadVideoById', video.videoId]); this.other(video, true); }
		cueVideoById(video) { yt.calls.push(['cueVideoById', video.videoId]); this.other(video, false); }
		getIframe() { return this.frame; }
		destroy() {
			clearTimeout(this.timer);
			clearInterval(this.clock);
			window.removeEventListener('message', this.pressed);
			this.frame.remove();
			yt.players.splice(yt.players.indexOf(this), 1);
		}
	}
	window.YT = { Player, PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } };
	setTimeout(() => window.onYouTubeIframeAPIReady?.());
}

/** What stands in the frame: a picture per video, and a press on it. */
const frame = (videos) => `<!doctype html><meta charset="utf-8"><style>html,body{height:100%;margin:0;overflow:hidden;background:#000}svg{display:block;width:100%;height:100%;cursor:pointer}</style>
<svg viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice"></svg><script>
const videos=${JSON.stringify(videos)};
function show(id){const v=videos[id];let s='<defs><linearGradient id="g" x2="0" y2="1">'+v.sky.map((c,i)=>'<stop offset="'+i/2+'" stop-color="'+c+'"/>').join('')+'</linearGradient></defs><rect width="1600" height="900" fill="url(#g)"/><circle cx="1130" cy="330" r="74" fill="#fff" opacity=".55"/>';
for(const [y,o] of [[520,.35],[620,.65],[730,1]]){let d='M0 900V'+y;for(let x=0;x<=1600;x+=100)d+='L'+x+' '+(y+60*Math.sin(x/170+y)+34*Math.sin(x/61+y));s+='<path d="'+d+'V900Z" fill="'+v.land+'" opacity="'+o+'"/>'}
document.querySelector('svg').innerHTML=s}
show(location.pathname.split('/').pop());
onmessage=e=>e.data.madeUp&&show(e.data.madeUp);
document.querySelector('svg').onclick=()=>parent.postMessage('made-up-press','*');
</script>`;

/**
 * Stands in for YouTube in this browser window. `asked` is every address of YouTube that was asked.
 * `script.comes`: false lets the script hang, like a network that swallows it. `titles`: false keeps the
 * titles back outside the player, as the desktop app finds it.
 */
export async function madeUpYouTube(context, { settings = {}, titles = true } = {}) {
	const asked = [];
	const script = { comes: true };
	await context.addInitScript((settings) => { window.__ytSettings = settings; }, settings);
	await context.route(/^https?:\/\/([\w-]+\.)*(youtube|youtube-nocookie|ytimg|googlevideo|google|gstatic|doubleclick)\.(com|net)\//, async (route) => {
		const url = new URL(route.request().url());
		asked.push(url.href);
		if (url.pathname === '/iframe_api') {
			if (script.comes) await route.fulfill({ contentType: 'text/javascript', body: `(${inThePage})(${JSON.stringify(VIDEOS)})` });
		} else if (url.pathname.startsWith('/embed/')) await route.fulfill({ contentType: 'text/html', body: frame(VIDEOS) });
		else if (url.pathname === '/oembed') {
			const video = titles && VIDEOS[new URL(url.searchParams.get('url')).searchParams.get('v')];
			await route.fulfill({ status: video ? 200 : 404, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify({ title: video?.title }) });
		} else await route.abort();
	});
	return { asked, script };
}

/** Where this page's player is, as if everybody had been asked at the same moment. Null without one that plays. */
export const playsAt = (page) => page.evaluate(() => {
	const player = window.__yt?.players[0];
	return player?.state === 1 ? player.getCurrentTime() - Date.now() / 1000 : null;
});
