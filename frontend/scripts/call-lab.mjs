// People in real calls: an empty server of its own, the app served by Vite, and one browser page per
// person with a made-up camera and microphone. Shared by the call checks.
// WABI_CALL_TEST_OLD_APP names the `frontend` folder of an older copy of the app (with its packages
// installed); a person opened with `old: true` then uses that one, against the same server.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { TONES, hearTones, playTones } from './call-sound.mjs';
import { apiOf } from './signed-in-page.mjs';
import { slowLine } from './slow-line.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const here = fileURLToPath(new URL('../', import.meta.url));

/** Sound energy in 1.3 s: a muted microphone leaves up to 3e-7 of rounding noise, the test tone 1e-2 or more. */
const AUDIBLE = 1e-4;

/** Asks again until `check` is true. For a check in a page that needs `await`: see until-true.test. */
export async function until(what, check, timeout = 30_000) {
	let last;
	for (const end = Date.now() + timeout; Date.now() < end;) {
		last = await check();
		if (last === true) return;
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
	throw new Error(`Did not happen within ${timeout / 1000} s: ${what}${last === false ? '' : ` (last seen: ${JSON.stringify(last)})`}`);
}

async function serve() {
	const packages = await realpath(join(here, 'node_modules'));
	const vite = await createServer({ root: here, server: { host: '127.0.0.1', port: 0, open: false, fs: { allow: [dirname(here), packages] } } });
	await vite.listen();
	return { address: `http://127.0.0.1:${vite.httpServer.address().port}`, stop: () => vite.close() };
}

/** SvelteKit serves the folder it was started in, so the older app needs a process of its own. */
async function serveOld(root) {
	const packages = await realpath(join(root, 'node_modules'));
	const cache = await mkdtemp(join(tmpdir(), 'wabi-old-app-'));
	const program = `const { createServer } = await import('vite');
		const vite = await createServer({ logLevel: 'error', cacheDir: ${JSON.stringify(cache)}, server: { host: '127.0.0.1', port: 0, open: false, watch: null, fs: { allow: ${JSON.stringify([dirname(root), packages])} } } });
		await vite.listen(); console.log('address http://127.0.0.1:' + vite.httpServer.address().port);`;
	const child = spawn(process.execPath, ['--input-type=module', '-e', program], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
	const address = await new Promise((resolve, reject) => {
		child.stdout.on('data', (text) => { const found = /address (\S+)/.exec(text); if (found) resolve(found[1]); });
		child.once('exit', () => reject(new Error(`The older app in ${root} could not be served`)));
	});
	return { address, stop: async () => { child.kill(); await rm(cache, { recursive: true, force: true }); } };
}

/** What Playwright switches off, so that a tab behind another one is slowed down as in everybody's browser. */
const NOT_SLOWED = ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'];

/** Runs in the page: `kind` (camera or screen) shows a made-up picture from now on, a white square on green.
 *  A still one never changes; another one has a bar that runs over it. Call it again to turn or change it. */
function paintIn({ kind, width, height, still }) {
	const all = window.__paints ??= {};
	const paint = all[kind] ??= { canvas: document.createElement('canvas') };
	const { canvas } = paint, side = Math.round(Math.min(width, height) / 2);
	Object.assign(canvas, { width, height });
	const draw = (bar) => {
		const ctx = canvas.getContext('2d');
		ctx.fillStyle = '#00a000'; ctx.fillRect(0, 0, width, height);
		ctx.fillStyle = '#ffffff'; ctx.fillRect((width - side) / 2, (height - side) / 2, side, side);
		if (!still) { ctx.fillStyle = '#0000c0'; ctx.fillRect(0, bar % height, width, 4); }
	};
	clearInterval(paint.timer);
	draw(0);
	let bar = 0;
	if (!still) paint.timer = setInterval(() => draw(bar += 4), 50);
	const media = navigator.mediaDevices;
	if (kind === 'screen') media.getDisplayMedia = async () => {
		const stream = canvas.captureStream(15);
		// A real screen gives its first picture at once; a canvas gives one when something is painted.
		if (still) for (const ms of [50, 150, 300]) setTimeout(() => draw(0), ms);
		return stream;
	};
	else {
		const real = all.getUserMedia ??= media.getUserMedia.bind(media);
		media.getUserMedia = async (want) => {
			if (!want?.video) return real(want);
			const stream = canvas.captureStream(24);
			if (want.audio) for (const track of (await real({ audio: want.audio })).getAudioTracks()) stream.addTrack(track);
			return stream;
		};
	}
}

/** Runs in the page before the app does, in Playwright's WebKit: that one has no microphone, and lets no sound start before somebody clicked. */
function likeSafari() {
	const media = window.__media = navigator.mediaDevices; // held, or WebKit makes a new one without what is written on it
	const all = [], Real = window.AudioContext;
	window.AudioContext = class extends Real { constructor(...how) { super(...how); all.push(this); } };
	addEventListener('pointerdown', () => { for (const one of all) if (one.state !== 'running') void one.resume(); }, true);
	media.enumerateDevices = async () => [{ kind: 'audioinput', label: 'Microphone', deviceId: 'made-up', groupId: 'made-up' }];
}

/** A sound file with somebody who talks: words of three syllables with a breath between them, over and over. */
async function talking(folder) {
	const rate = 48_000, file = join(folder, 'talking.wav'), sound = Buffer.alloc(44 + rate * 22 / 10);
	sound.write('RIFF', 0); sound.writeUInt32LE(sound.length - 8, 4); sound.write('WAVEfmt ', 8);
	sound.writeUInt32LE(16, 16); sound.writeUInt16LE(1, 20); sound.writeUInt16LE(1, 22);
	sound.writeUInt32LE(rate, 24); sound.writeUInt32LE(2 * rate, 28); sound.writeUInt16LE(2, 32); sound.writeUInt16LE(16, 34);
	sound.write('data', 36); sound.writeUInt32LE(sound.length - 44, 40);
	for (let at = 0; at < 0.75 * rate; at++) {
		const part = (at / rate % 0.25) / 0.18;
		if (part >= 1) continue;
		let voice = 0;
		for (let tone = 1; tone <= 12; tone++) voice += Math.sin(2 * Math.PI * 130 * tone * at / rate) / tone;
		sound.writeInt16LE(Math.round(9000 * Math.sin(Math.PI * part) * voice), 44 + 2 * at);
	}
	await writeFile(file, sound);
	return file;
}

/**
 * `chromium` comes from the check itself: run-browser-checks.mjs finds the checks by that import.
 * `hiding`: for a check in which somebody looks at another tab.
 * `talk`: everybody's microphone hears somebody who talks. The browser's own only ticks, twice a second for 20 ms.
 * `webkit`: Playwright's, for people with `safari`.
 */
export async function startCallLab(chromium, { mode = 'p2p-only', env = {}, hiding = false, talk = false, webkit } = {}) {
	const server = await emptyServer({ env });
	const api = apiOf(server.origin);
	process.env.VITE_SOCKET_URL = server.origin;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	const app = await serve();
	const oldRoot = process.env.WABI_CALL_TEST_OLD_APP;
	const lines = [];
	let oldApp, safariBrowser, registering = Promise.resolve();
	const sounds = talk ? await mkdtemp(join(tmpdir(), 'wabi-talking-')) : null;
	const browser = await chromium.launch({
		headless: false,
		// Three cameras: the second one Chromium makes up is a depth camera, whose picture nobody can send.
		args: ['--use-fake-device-for-media-stream=device-count=3', '--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required',
			...(sounds ? [`--use-file-for-fake-audio-capture=${await talking(sounds)}`] : [])],
		executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined,
		ignoreDefaultArgs: hiding ? NOT_SLOWED : undefined
	});

	async function visitor(name) {
		const { status, body } = await api('/auth/guest', { body: { username: name } });
		assert.equal(status, 200, `guest ${name}`);
		return { id: body.user.id, name: body.user.username, token: body.accessToken, refresh: body.refreshToken, origin: server.origin };
	}

	/** `direct: false`: an app that has no connections from browser to browser, as the Linux app.
	 *  `line`: this person's own line, see slow-line.mjs; `me.line.change` makes it worse or better.
	 *  `tones`: the microphone hears tones by the clock, for `me.listens`. See call-sound.mjs.
	 *  `voiceStays`: a browser that makes no voice smaller by itself on a weak line, as Safari.
	 *  `touch`: a device for fingers, as a phone.
	 *  `safari`: in the engine of an iPhone and of the Linux app. It has to hear `tones`, and somebody has to click before the first sound. */
	async function person(name, { old = false, route = mode, account, guest = false, relayOnly = false, direct = true, line, tones = false, voiceStays = false, viewport = { width: 1280, height: 800 }, touch = false, safari = false } = {}) {
		if (old) {
			assert.ok(oldRoot, 'WABI_CALL_TEST_OLD_APP names no older copy of the app');
			oldApp ??= await serveOld(oldRoot);
		}
		// One after another: a new server refuses two first accounts at the same moment.
		account ??= await (registering = registering.catch(() => undefined).then(() => guest ? visitor(name) : api.register(name)));
		const own = line && await slowLine(server.origin, line);
		if (own) { lines.push(own); account = { ...account, origin: own.origin }; }
		if (safari) safariBrowser ??= await webkit.launch({ headless: false });
		const context = safari ? await safariBrowser.newContext({ viewport }) : await browser.newContext({ viewport, isMobile: touch, hasTouch: touch, permissions: ['microphone', 'camera'] });
		if (safari) await context.addInitScript(likeSafari);
		if (own) await context.exposeFunction('__door', own.candidate);
		if (tones) await context.addInitScript(playTones, TONES);
		await context.addInitScript(({ account, route, guest, relayOnly, direct, through, voiceStays }) => {
			const scope = encodeURIComponent(account.origin);
			if (through) sessionStorage.setItem('wabi.serverUrlSession', through);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.token);
			if (account.refresh) sessionStorage.setItem(`wabi_refresh_token:${scope}`, account.refresh);
			if (guest) sessionStorage.setItem(`wabi_temp_guest:${scope}`, '1');
			if (guest) sessionStorage.setItem(`wabi_guest_stays_until:${scope}`, String(Date.now() + 3_600_000));
			localStorage.setItem(`wabi_username:${scope}`, account.name);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.id));
			if (!localStorage.getItem('wabi_call_transport_mode')) localStorage.setItem('wabi_call_transport_mode', route);
			localStorage.setItem('notificationsEnabled', 'false');
			const Peer = RTCPeerConnection;
			window.__peers = [];
			window.__relayOnly = relayOnly;
			window.RTCPeerConnection = class extends Peer {
				constructor(config, ...rest) { super(window.__relayOnly ? { ...config, iceTransportPolicy: 'relay' } : config, ...rest); window.__peers.push(this); }
				setConfiguration(config) { super.setConfiguration(window.__relayOnly ? { ...config, iceTransportPolicy: 'relay' } : config); }
			};
			if (through) {
				// A direct call goes over this person's line, too: neither side is told an address of the other that goes past it.
				const bare = (description) => description && { type: description.type, sdp: description.sdp?.replace(/^a=(candidate|end-of-candidates).*\r\n/gm, '') };
				const door = async (whose, one) => {
					const candidate = await window.__door(whose, one.candidate);
					return candidate && { candidate, sdpMid: one.sdpMid, sdpMLineIndex: one.sdpMLineIndex, usernameFragment: one.usernameFragment };
				};
				window.RTCPeerConnection = class extends window.RTCPeerConnection {
					set onicecandidate(tell) {
						super.onicecandidate = tell && (async (event) => {
							const candidate = event.candidate && await door('mine', event.candidate);
							if (candidate || !event.candidate) tell.call(this, { candidate });
						});
					}
					async createOffer(...how) { return bare(await super.createOffer(...how)); }
					async createAnswer(...how) { return bare(await super.createAnswer(...how)); }
					setRemoteDescription(description) { return super.setRemoteDescription(bare(description)); }
					async addIceCandidate(one) {
						const candidate = one?.candidate ? await door('theirs', one) : one;
						if (candidate !== '') await super.addIceCandidate(candidate);
					}
				};
			}
			if (voiceStays) {
				const { getParameters, setParameters } = RTCRtpSender.prototype;
				const plain = (settings) => { for (const one of settings.encodings ?? []) delete one.adaptivePtime; return settings; };
				RTCRtpSender.prototype.getParameters = function () { return plain(getParameters.call(this)); };
				RTCRtpSender.prototype.setParameters = function (settings) { return setParameters.call(this, plain(settings)); };
			}
			if (!direct) delete window.RTCPeerConnection;
		}, { account, route, guest, relayOnly, direct, through: own?.origin, voiceStays });
		const page = await context.newPage();
		page.setDefaultTimeout(30_000);
		page.setDefaultNavigationTimeout(90_000);
		const console = [];
		page.on('console', (message) => console.push(`${message.type()}: ${message.text()}`));
		page.on('pageerror', (error) => console.push(`pageerror: ${error.message}`));
		const stable = `user-${account.id}`;
		let front;
		const me = {
			name, account, stable, page, context, console, line: own,
			async open() {
				await page.goto(old ? oldApp.address : app.address, { waitUntil: 'domcontentloaded' });
				await waitForAppShell(page, { timeout: 90_000 });
				await me.ready();
			},
			ready: () => until(`${name} is connected`, () => page.evaluate(async () =>
				(await import('/src/lib/socketConnection.ts')).getSocket()?.connected === true && (await import('/src/lib/groupAccess.ts')).groupMembership.ready())),
			/** One of the app's own call functions, with the live connection in front. */
			call: (action, ...args) => page.evaluate(async ({ action, args }) => {
				const socket = (await import('/src/lib/socketConnection.ts')).getSocket();
				await (await import('/src/lib/calling.ts'))[action](socket, ...args);
			}, { action, args }),
			/** From now on no other computer reaches this one straight, as between two homes without a call helper. */
			apart: (apart) => page.evaluate((apart) => { window.__relayOnly = apart; }, apart),
			/** A call function that takes no connection, as a button in the call bar uses it. */
			press: (action) => page.evaluate(async (action) => { (await import('/src/lib/calling.ts'))[action](); }, action),
			emit: (event, data) => page.evaluate(async ({ event, data }) => { (await import('/src/lib/socketConnection.ts')).getSocket().emit(event, data); }, { event, data }),
			/** Sends a request and waits for the answer that carries its number. */
			request: (event, data, answer) => page.evaluate(async ({ event, data, answer }) => {
				const socket = (await import('/src/lib/socketConnection.ts')).getSocket(), requestId = crypto.randomUUID();
				return new Promise((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error(`no ${answer} for ${event}`)), 10_000);
					const heard = (row) => {
						if (row.requestId !== requestId) return;
						clearTimeout(timer); socket.off(answer, heard);
						if (row.ok) resolve(row); else reject(new Error(row.message || row.error || `${event} was refused`));
					};
					socket.on(answer, heard);
					socket.emit(event, { ...data, requestId });
				});
			}, { event, data, answer }),
			/** Chooses another microphone or camera, as the sound settings do. */
			device: (kind) => page.evaluate(async (kind) => {
				const media = await import('/src/lib/mediaRuntime.ts'), calling = await import('/src/lib/calling.ts');
				const found = (await navigator.mediaDevices.enumerateDevices()).filter((one) => one.kind === kind);
				const other = found.at(-1);
				if (found.length < 2 || !other.deviceId) throw new Error(`no second ${kind}`);
				if (kind === 'audioinput') { media.setPreferredMicDeviceId(other.deviceId); await calling.applyCurrentAudioProcessingToLocalTrack(); }
				else media.setPreferredCameraDeviceId(other.deviceId);
				return other.deviceId;
			}, kind),
			/** In a group the voices come over a direct connection or through the server: what counts is that the app hears somebody. */
			hearsInGroup: (other, wanted, why) => until(`${name} ${wanted ? 'hears' : 'does not hear'} ${other.name}, ${why}`, () => page.evaluate(async ({ id, wanted }) => {
				const { speakingUsers } = await import('/src/lib/calling.ts');
				let heard = false;
				const stop = speakingUsers.subscribe((users) => { heard ||= [...users].some((user) => String(user).replace(/^user-/, '') === id); });
				for (const end = Date.now() + 2500; Date.now() < end && !(wanted && heard);) await new Promise((resolve) => setTimeout(resolve, 50));
				stop();
				return heard === wanted;
			}, { id: String(other.account.id), wanted }), 25_000),
			seesInGroup: (other, what, wanted, why) => until(`${name} ${wanted ? 'sees' : 'does not see'} the ${what} of ${other.name}, ${why}`, async () => (await page.evaluate(async ({ id, what }) => {
				const read = (store) => { let value; store.subscribe((next) => { value = next; })(); return value; };
				const c = await import('/src/lib/calling.ts'), { selectedRemoteVideo } = await import('/src/lib/callingVideoState.ts');
				const call = read(c.activeCalls).find((entry) => entry.userId === id);
				const streams = [read(selectedRemoteVideo).get(`${id}:${what}`), what === 'screen' ? read(c.screenShares).find((entry) => entry.userId === id)?.stream : call?.isVideoEnabled ? call.stream : null];
				const moving = await Promise.all(streams.map(async (stream) => {
					if (!stream?.getVideoTracks().length) return false;
					const video = Object.assign(document.createElement('video'), { muted: true, srcObject: stream });
					void video.play().catch(() => undefined);
					await new Promise((resolve) => setTimeout(resolve, 900));
					const frames = video.getVideoPlaybackQuality().totalVideoFrames;
					video.srcObject = null;
					return frames > (what === 'camera' ? 3 : 0); // a screen sends little while nothing on it changes
				}));
				return { shown: streams.some((stream) => stream?.getVideoTracks().length), moving: moving.some(Boolean) };
			}, { id: other.stable, what }).then((seen) => (wanted ? seen.moving : !seen.shown) || seen)), 25_000),
			/** Everybody this person's app shows in the group call. */
			inGroup: (channelId) => page.evaluate(async (channelId) => {
				const read = (store) => { let value; store.subscribe((next) => { value = next; })(); return value; };
				const c = await import('/src/lib/calling.ts'), { selectedRemoteVideo } = await import('/src/lib/callingVideoState.ts');
				return [...new Set([...(c.callSessionManager.get(channelId)?.participants ?? []), ...read(c.activeCalls), ...read(c.screenShares)].map((one) => one.userId)
					.concat([...read(selectedRemoteVideo).keys()].map((key) => key.split(':')[0])))];
			}, channelId),
			enter: (room) => me.call('joinVoiceChannel', room),
			leave: (room) => me.call('leaveVoiceChannel', room),
			/** A made-up picture for the camera or the screen: see paintIn. */
			paint: (kind, { width = 640, height = 360, still = false } = {}) => page.evaluate(paintIn, { kind, width, height, still }),
			/** This person looks at another tab. Playwright lets every page believe it is looked at; that ends here. */
			async hide() {
				front = await context.newPage();
				for (const one of [page, front]) await one._connection.toImpl(one).delegate._mainFrameSession._client.send('Emulation.setFocusEmulationEnabled', { enabled: false });
				await front.bringToFront();
				await until(`the tab of ${name} is hidden`, () => page.evaluate(() => document.hidden), 10_000);
			},
			async show() {
				await page.bringToFront();
				await front.close();
				await until(`the tab of ${name} is in front again`, () => page.evaluate(() => !document.hidden), 10_000);
			},
			/** The picture that comes from somebody through the server, looked at for `ms`: new pictures in a second, its size, and
			 *  how much wider than high the white square of paintIn is in it. Null when there is none. */
			picture: (other, kind = 'camera', ms = 1500) => page.evaluate(async ({ key, ms }) => {
				const { wabidbRemoteVideoStreams } = await import('/src/lib/wabidbVideoLane.ts');
				let stream; wabidbRemoteVideoStreams.subscribe((all) => { stream = all.get(key); })();
				if (!stream?.getVideoTracks().length) return null;
				const video = Object.assign(document.createElement('video'), { muted: true, srcObject: stream });
				void video.play().catch(() => undefined);
				await new Promise((resolve) => setTimeout(resolve, ms));
				const { videoWidth: width, videoHeight: height } = video, seen = video.getVideoPlaybackQuality().totalVideoFrames;
				let square = null, green = false;
				if (width) {
					const ctx = Object.assign(document.createElement('canvas'), { width, height }).getContext('2d', { willReadFrequently: true });
					ctx.drawImage(video, 0, 0);
					const { data } = ctx.getImageData(0, 0, width, height), white = (x, y) => data[(y * width + x) * 4] > 160 && data[(y * width + x) * 4 + 2] > 160;
					let across = 0, down = 0;
					for (let x = 0; x < width; x++) if (white(x, height >> 1)) across++;
					for (let y = 0; y < height; y++) if (white(width >> 1, y)) down++;
					const corner = (Math.round(height * 0.05) * width + Math.round(width * 0.05)) * 4;
					green = data[corner + 1] > 90 && data[corner] < 90;
					square = down ? across / down : null;
				}
				video.srcObject = null;
				return { perSecond: seen * 1000 / ms, width, height, square, green };
			}, { key: `${other.stable}:${kind}`, ms }),
			moves: (other, kind, why, least = 5) => until(`${name} sees the ${kind} of ${other.name} move, ${why}`, async () => {
				const seen = await me.picture(other, kind);
				return (seen?.perSecond ?? 0) >= least || seen;
			}, 20_000),
			/** From now on every piece of voice says when it was sent. Again after a new connection. */
			stampVoice: () => page.evaluate(async () => {
				const socket = (await import('/src/lib/socketConnection.ts')).getSocket(), emit = socket.emit;
				socket.emit = function (event, data, ...rest) { return emit.call(this, event, event === 'wabidb-media' && data.kind !== 'video' ? { ...data, sentAt: Date.now() } : data, ...rest); };
			}),
			/** How late the voice of the others comes in, in ms, while this goes on for `ms`; `gap` is the longest silence between two pieces. */
			voiceLate: (ms) => page.evaluate(async (ms) => {
				const socket = (await import('/src/lib/socketConnection.ts')).getSocket(), late = [], came = [performance.now()];
				const heard = (data) => { if (data?.sentAt) { late.push(Date.now() - data.sentAt); came.push(performance.now()); } };
				socket.on('wabidb-media', heard);
				await new Promise((resolve) => setTimeout(resolve, ms));
				socket.off('wabidb-media', heard);
				came.push(performance.now());
				late.sort((a, b) => a - b);
				const at = (part) => late[Math.min(late.length - 1, Math.floor(late.length * part))] ?? null;
				return { pieces: late.length, middle: at(0.5), worst5: at(0.95), worst: at(1), gap: Math.round(Math.max(...came.slice(1).map((time, i) => time - came[i]))) };
			}, ms),
			/** What comes out of this person's speakers for `ms`, when the other one was opened with `tones`: see hearTones. */
			listens: (ms) => page.evaluate(hearTones, { ...TONES, ms }),
			/** What stands on this person's call screen: its title, the number of people it names, and everybody there with whether
			 *  a picture of them moves and whether they are marked as speaking or muted. `open: false`: as it is, nobody opens it. */
			screen: ({ open = true } = {}) => page.evaluate(async (open) => {
				if (open) (await import('/src/lib/calling.ts')).openChannelCallPanel();
				await new Promise((resolve) => setTimeout(resolve, 100));
				const text = (within, what) => within.querySelector(what)?.textContent.trim().replace(/\s+/g, ' ') ?? null;
				const all = [...document.querySelectorAll('.call-stage :is(.media-tile, .cstage-person, .cstage-chip, .cstage-tile)')];
				const seen = (one) => one.querySelector('video')?.getVideoPlaybackQuality().totalVideoFrames ?? 0, before = all.map(seen);
				await new Promise((resolve) => setTimeout(resolve, 500));
				return { title: text(document, '.call-head__title'), count: text(document, '.call-head__meta'), people: all.map((one, i) => ({
					name: text(one, '.name > span, .cstage-person__name, .cstage-chip__name, .cstage-tile-label'),
					...(one.querySelector('video') ? { moves: seen(one) > before[i] + 2 } : {}), ...(one.classList.contains('speaking') ? { speaking: true } : {}),
					...(one.querySelector('[aria-label="Muted"], .cstage-mark--muted') ? { muted: true } : {}),
					...(text(one, '.away, .cstage-person__state') ? { says: text(one, '.away, .cstage-person__state') } : {}) })) };
			}, open),
			/** How often the mark of who speaks comes or goes on somebody's tile in a call, within four seconds. */
			markChanges: (other) => page.evaluate((name) => new Promise((resolve, reject) => {
				const shown = () => [...document.querySelectorAll('.call-stage :is(.media-tile, .cstage-person)')].find((one) => one.querySelector('.name > span, .cstage-person__name')?.textContent.trim() === name);
				if (!shown()) return reject(new Error(`${name} is not on the call screen`));
				const on = () => Boolean(shown()?.classList.contains('speaking'));
				let last = on(), changes = 0;
				const watch = new MutationObserver(() => { const now = on(); if (now !== last) { last = now; changes++; } });
				watch.observe(document.querySelector('.call-stage'), { subtree: true, childList: true, attributeFilter: ['class'] });
				setTimeout(() => { watch.disconnect(); resolve(changes); }, 4000);
			}), other.name),
			ring: (other, video = false) => me.call('startCall', other.stable, video, { scope: 'dm', displayName: other.name }),
			incoming: page.locator('.incoming-call-modal'),
			answer: () => me.incoming.getByRole('button', { name: 'Answer' }).click(),
			hangUp: () => me.call('endCall'),
			camera: () => me.call('toggleVideo'),
			state: () => page.evaluate(async () => {
				const read = (store) => { let value; store.subscribe((next) => { value = next; })(); return value; };
				const c = await import('/src/lib/calling.ts');
				const outgoing = read(c.outgoingCall), incoming = read(c.incomingCall);
				return { inCall: read(c.isInCall), mode: read(c.callMode), notice: read(c.callOfflineNotice), session: read(c.activeCallSessionId),
					outgoing: outgoing?.status ?? null, incoming: incoming?.userId ?? null, videoOff: read(c.isVideoOff), muted: read(c.isMuted), deafened: read(c.isDeafened),
					sharing: read(c.isSharing), route: read(c.callTransportState).activeTransport, connection: read(c.connectionState),
					microphone: (read(c.localStream)?.getTracks() ?? []).filter((track) => track.readyState === 'live').length,
					others: read(c.activeCalls).map((call) => call.userId), shares: read(c.screenShares).map((share) => share.userId) };
			}),
			/** What this person gets from another one now: is a camera picture shown, does it move, is there sound. `screen`: it moves;
			 *  `screenShown`: it is there, moving or not. */
			gets: (other) => page.evaluate(async ({ id, audible }) => {
				const read = (store) => { let value; store.subscribe((next) => { value = next; })(); return value; };
				const c = await import('/src/lib/calling.ts'), { selectedRemoteVideo } = await import('/src/lib/callingVideoState.ts');
				const call = read(c.activeCalls).find((entry) => entry.userId === id);
				const share = read(c.screenShares).find((entry) => entry.userId === id);
				// Through the server the pictures come another way than over a direct connection.
				const relayed = (what) => read(selectedRemoteVideo).get(`${id}:${what}`);
				const direct = call?.isVideoEnabled && call.stream.getVideoTracks().length ? call.stream : null;
				let heard = false;
				const stopListening = c.speakingUsers.subscribe((users) => { heard ||= [...users].some((user) => `user-${String(user).replace(/^user-/, '')}` === id); });
				const look = async (stream) => {
					if (!stream?.getVideoTracks().length) return 0;
					const video = Object.assign(document.createElement('video'), { muted: true, srcObject: stream });
					void video.play().catch(() => undefined);
					await new Promise((resolve) => setTimeout(resolve, 900));
					const frames = video.getVideoPlaybackQuality().totalVideoFrames;
					video.srcObject = null;
					return frames;
				};
				const sound = async () => {
					let bytes = 0;
					for (const pc of window.__peers) if (pc.connectionState === 'connected') for (const item of (await pc.getStats()).values()) if (item.type === 'inbound-rtp' && item.kind === 'audio') bytes += item.totalAudioEnergy ?? 0;
					return bytes;
				};
				const before = await sound();
				const [camera, screen] = await Promise.all([look(direct ?? relayed('camera')), look(share?.stream ?? relayed('screen')), new Promise((resolve) => setTimeout(resolve, 1300))]);
				const after = await sound();
				stopListening();
				// A screen may still come straight while the call itself goes through the server: what sounds there is not the voice.
				const throughServer = read(c.callTransportState).activeTransport === 'wabidb' || window.__peers.every((pc) => pc.connectionState !== 'connected');
				// 'still': the app shows a camera picture that does not move.
				return { camera: camera > 3 ? 'moving' : direct || relayed('camera') ? 'still' : 'none', screen: screen > 0, screenShown: Boolean(share || relayed('screen')), sound: throughServer ? heard : after - before > audible };
			}, { id: other.stable, audible: AUDIBLE }),
			sees: (other, wanted, why = '', timeout = 20_000) => until(`${name} gets ${JSON.stringify(wanted)} from ${other.name}${why && `, ${why}`}`, async () => {
				const got = await me.gets(other);
				return Object.entries(wanted).every(([key, value]) => got[key] === value) || got;
			}, timeout)
		};
		await me.open();
		return me;
	}

	/** A voice room of the first person's, with everybody a member. */
	async function room(owner, ...others) {
		const asked = async (one, path, body) => {
			const { status, body: answer } = await api(path, { token: one.account.token, body });
			assert.equal(status, 200, `${one.name} ${path}: ${JSON.stringify(answer)}`);
			return answer;
		};
		const { id } = await asked(owner, '/channels', { name: `room-${Math.random().toString(36).slice(2, 8)}`, channel_type: 'voice' });
		for (const one of others) await asked(one, `/channels/${id}/join`);
		return id;
	}

	/** Two people in a connected direct call. */
	async function connect(caller, callee, video = false) {
		await caller.ring(callee, video);
		await callee.answer();
		await caller.sees(callee, { sound: true }, 'at the start');
		await callee.sees(caller, { sound: true }, 'at the start');
	}

	async function ended(...people) {
		for (const one of people) await until(`${one.name} is out of the call, with the microphone and camera off`, async () => {
			const now = await one.state();
			return (!now.inCall && !now.session && now.outgoing === null && now.microphone === 0) || now;
		});
	}

	return { server, api, browser, person, room, connect, ended,
		stop: async () => { await browser.close(); await safariBrowser?.close(); for (const line of lines) await line.stop(); await app.stop(); await oldApp?.stop(); await server.stop(); if (sounds) await rm(sounds, { recursive: true, force: true }); } };
}

/**
 * The steps of a walk through calls. Every step runs, also after a failed one; `end` says which failed.
 * A failed step starts everybody over, unless the next steps need the call that is going on (`fresh: false`).
 */
export function callWalk(lab, mode) {
	const passed = [], failed = [], everybody = [];
	/** A state somebody is in; says what the app shows when it does not come. */
	const state = (one, wanted, why) => until(`${one.name} is ${JSON.stringify(wanted)}, ${why}`, async () => {
		const now = await one.state();
		return Object.entries(wanted).every(([key, value]) => (value instanceof RegExp ? value.test(now[key] ?? '') : JSON.stringify(now[key]) === JSON.stringify(value))) || now;
	}, 20_000);
	return {
		everybody, state,
		person: async (name, options) => { const one = await lab.person(name, options); everybody.push(one); return one; },
		quiet: (one, why) => state(one, { inCall: false, session: null, incoming: null, outgoing: null, microphone: 0, others: [] }, why),
		ringing: (one, from) => until(`${one.name} hears it ring`, async () => (await one.state()).incoming === from.stable),
		decline: (one) => one.incoming.getByRole('button', { name: 'Decline' }).click(),
		/** The connection of somebody breaks and the app makes a new one. They decline what rings, if asked: in between
		 *  ('away'), or before the app has noticed, so that it is lost on the way ('lost').
		 *  Returns how often the ringing stopped. */
		reconnects: (one, { declines } = {}) => one.page.evaluate(async (declines) => {
			const { getSocket } = await import('/src/lib/socketConnection.ts'), { groupMembership } = await import('/src/lib/groupAccess.ts');
			let pauses = 0;
			const stop = (await import('/src/lib/calling.ts')).incomingCall.subscribe((ring) => { if (!ring) pauses++; });
			const old = getSocket(), end = Date.now() + 15_000;
			const decline = () => document.querySelector('.incoming-call-modal .reject-btn').click();
			if (declines === 'lost') { old.io.engine.write = () => {}; decline(); }
			old.io.engine.close();
			while (old.connected) {
				if (Date.now() > end) throw new Error('the connection did not break');
				await new Promise((resolve) => setTimeout(resolve));
			}
			if (declines === 'away') decline();
			while (!(getSocket() !== old && getSocket()?.connected && groupMembership.ready())) {
				if (Date.now() > end) throw new Error('no new connection');
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			stop();
			return pauses;
		}, declines),
		/** The app lets go of a connection on which the server was silent for too long. For a moment it has none at all, and in that moment they press this. */
		between: (one, button) => one.page.evaluate(async (button) => {
			const { socketManager, getSocket } = await import('/src/lib/socketConnection.ts');
			socketManager.destroySocket(); socketManager.scheduleReconnect();
			await new Promise((resolve) => setTimeout(resolve, 50));
			if (getSocket()) throw new Error('the app has a connection already');
			[...document.querySelectorAll(button)].at(-1).click();
		}, button),
		/** Out of the app: the sign-in page is there, and nothing of the call goes on behind it. */
		silenced: async (one) => {
			await one.page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
			await lab.ended(one);
			assert.ok(await one.page.evaluate(() => window.__peers.every((pc) => pc.connectionState === 'closed')), `${one.name} still has a connection`);
		},
		async step(what, act, { fresh = true, limit = 150 } = {}) {
			const began = Date.now(), took = () => `(${Math.round((Date.now() - began) / 1000)} s)`;
			let timer;
			// Something in a page that never answers would hold up the whole walk without a word.
			const tooLong = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Nothing more happened, stopped after ${limit} s`)), limit * 1000); });
			const acting = act();
			acting.catch(() => {}); // when it was stopped, nobody waits for its end any more
			try { await Promise.race([acting, tooLong]); passed.push(what); console.log(`  ok    ${what} ${took()}`); }
			catch (error) {
				failed.push(what);
				console.log(`  FAIL  ${what} ${took()}\n        ${error.message}`);
				if (fresh) for (const one of everybody) if (!one.page.isClosed()) { await one.page.reload().catch(() => {}); await one.ready().catch(() => {}); }
			} finally { clearTimeout(timer); }
		},
		end() {
			if (failed.length) { console.error(`FAILED: ${failed.join('; ')}`); process.exitCode = 1; }
			else console.log(`PASS: ${passed.length} steps (${mode})`);
		}
	};
}
