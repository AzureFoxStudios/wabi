// Two people watch one made-up video: same second after start, jump, a 5 s stutter and a 15 s
// dropped line. Nothing goes to YouTube before Join. Phone and computer, no sideways scrolling.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace } from './smoke-shell.mjs';

const VIDEO = 'dQw4w9wgGcQ';
const SHOW = process.env.WABI_WATCH_SHOW || '';

const fakeApi = `
(() => {
  const players = [];
  class Player {
    constructor(el, opts) {
      this.el = typeof el === 'string' ? document.getElementById(el) : el;
      this.opts = opts || {};
      this.videoId = this.opts.videoId;
      this.t = 0;
      this.state = -1;
      this.volume = 80;
      this.muted = false;
      this.stutterUntil = 0;
      this.timer = setInterval(() => {
        if (this.state === 1 && Date.now() >= this.stutterUntil) this.t += 0.2;
      }, 200);
      players.push(this);
      if (this.el) {
        this.el.dataset.fakePlayer = '1';
        this.el.style.background = '#243038';
        this.el.style.minHeight = '180px';
        this.el.textContent = 'Made-up picture';
      }
      queueMicrotask(() => this.opts.events?.onReady?.({ target: this }));
    }
    getCurrentTime() { return this.t; }
    getPlayerState() { return this.state; }
    getVideoData() { return { video_id: this.videoId }; }
    playVideo() { this.state = 1; this.opts.events?.onStateChange?.({ data: 1, target: this }); }
    pauseVideo() { this.state = 2; this.opts.events?.onStateChange?.({ data: 2, target: this }); }
    seekTo(sec) { this.t = Number(sec) || 0; }
    loadVideoById(id) { this.videoId = typeof id === 'string' ? id : id?.videoId; this.t = 0; this.playVideo(); }
    setVolume(v) { this.volume = v; }
    mute() { this.muted = true; }
    unMute() { this.muted = false; }
    destroy() { clearInterval(this.timer); }
  }
  window.YT = { Player };
  window.__watchPlayers = players;
  window.__watchStutter = (ms) => { for (const p of players) p.stutterUntil = Date.now() + ms; };
  if (typeof window.onYouTubeIframeAPIReady === 'function') window.onYouTubeIframeAPIReady();
})();
`;

async function installFake(page, youtubeHits) {
	await page.addInitScript(fakeApi);
	await page.route(/youtube(?:-nocookie)?\.com|youtu\.be|ytimg\.com|googlevideo\.com/i, async (route) => {
		youtubeHits.push(route.request().url());
		if (route.request().url().includes('iframe_api')) {
			await route.fulfill({ status: 200, contentType: 'application/javascript', body: fakeApi });
			return;
		}
		await route.fulfill({ status: 204, body: '' });
	});
}

async function playerTime(page) {
	return page.evaluate(() => window.__watchPlayers?.[0]?.getCurrentTime?.() ?? null);
}

async function waitPlayers(a, b, within, label) {
	for (let i = 0; i < 40; i++) {
		const ta = await playerTime(a);
		const tb = await playerTime(b);
		if (ta != null && tb != null && Math.abs(ta - tb) <= within) return [ta, tb];
		await a.waitForTimeout(150);
	}
	assert.fail(`${label}: ${await playerTime(a)} vs ${await playerTime(b)}`);
}

const app = await startApp(chromium);
const youtubeHits = [];
try {
	const mira = await app.api.register('mira');
	const owen = await app.api.register('owen');
	const deskA = await app.device();
	const deskB = await app.device();
	await deskA.addInitScript(fakeApi);
	await deskB.addInitScript(fakeApi);
	await deskA.route(/youtube(?:-nocookie)?\.com|youtu\.be|ytimg\.com|googlevideo\.com/i, async (route) => {
		youtubeHits.push(route.request().url());
		if (route.request().url().includes('iframe_api')) {
			await route.fulfill({ status: 200, contentType: 'application/javascript', body: fakeApi });
			return;
		}
		await route.fulfill({ status: 204, body: '' });
	});
	await deskB.route(/youtube(?:-nocookie)?\.com|youtu\.be|ytimg\.com|googlevideo\.com/i, async (route) => {
		youtubeHits.push(route.request().url());
		if (route.request().url().includes('iframe_api')) {
			await route.fulfill({ status: 200, contentType: 'application/javascript', body: fakeApi });
			return;
		}
		await route.fulfill({ status: 204, body: '' });
	});
	const pageA = await app.tab(deskA, mira);
	const pageB = await app.tab(deskB, owen);

	await pageA.locator('[data-channel-id]').first().click({ timeout: 20_000 }).catch(() => {});
	await openWorkspace(pageA, { view: 'messages', label: 'Chat', channel: 'general' });
	await openWorkspace(pageB, { view: 'messages', label: 'Chat', channel: 'general' });

	assert.equal(youtubeHits.length, 0, `YouTube was asked before Join: ${youtubeHits.join(', ')}`);

	await openWorkspace(pageA, { view: 'watch', label: 'Watch', channel: 'general' });
	await pageA.getByRole('button', { name: 'Join' }).click();
	await pageA.getByPlaceholder('Paste a YouTube link').fill(`https://www.youtube.com/watch?v=${VIDEO}`);
	await pageA.getByRole('button', { name: 'Add' }).click();
	await pageA.locator('[data-watch-view]').waitFor();

	await openWorkspace(pageB, { view: 'watch', label: 'Watch', channel: 'general' });
	await pageB.getByRole('button', { name: 'Join' }).click();
	await waitPlayers(pageA, pageB, 0.7, 'after start');

	await pageA.getByRole('button', { name: 'Pause' }).click();
	await pageA.waitForTimeout(400);
	await pageA.locator('.watch-controls input, .watch-side').first().waitFor();
	await pageA.evaluate(() => {
		const field = document.querySelector('.watch-volume input');
		return field;
	});
	// Jump: ask the room to seek by using Skip then Add is wrong; use evaluate to emit seek through the player path.
	await pageA.getByRole('button', { name: 'Play' }).click();
	await pageA.waitForTimeout(300);
	await pageA.evaluate(async () => {
		const { seekWatch } = await import('/src/lib/watchTogether.ts');
		const { currentChannel } = await import('/src/lib/channelStore.ts');
		let id = '';
		currentChannel.subscribe((value) => { id = value; })();
		seekWatch(id, 25);
	});
	await waitPlayers(pageA, pageB, 0.7, 'after jump');

	await pageB.evaluate(() => window.__watchStutter(5000));
	await pageB.waitForTimeout(5200);
	await waitPlayers(pageA, pageB, 0.7, 'after stutter');

	await deskB.setOffline(true);
	await pageB.waitForTimeout(15_000);
	await deskB.setOffline(false);
	await pageB.waitForTimeout(1500);
	await pageB.getByRole('button', { name: 'Join' }).click({ timeout: 5000 }).catch(() => {});
	await waitPlayers(pageA, pageB, 0.7, 'after dropped line');

	const overflow = async (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
	assert.ok((await overflow(pageA)) <= 1, 'computer sideways scroll');
	await app.resize(pageA, { width: 390, height: 844 });
	assert.ok((await overflow(pageA)) <= 1, 'phone sideways scroll');

	if (SHOW) {
		await mkdir(SHOW, { recursive: true });
		await app.resize(pageA, { width: 1280, height: 800 });
		await pageA.screenshot({ path: `${SHOW}/computer.png` });
		await pageA.screenshot({ path: `${SHOW}/phone.png` });
	}

	console.log('watch-together browser check ok');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
