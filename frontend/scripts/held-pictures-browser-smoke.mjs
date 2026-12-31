// A direct connection holds its pictures back by playing both parts of a negotiation (holdPictures in callNegotiation.ts).
// Every browser reads descriptions in its own way, so this runs the app's real negotiation between two of them: Chromium with
// itself, and with Firefox where that is installed. The voices go on all the time, and after everything the two may do
// meanwhile the picture comes back.
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, firefox } from 'playwright';

const here = fileURLToPath(new URL('./', import.meta.url));
const { outputFiles: [{ text: negotiation }] } = await build({
	stdin: { contents: "import * as negotiation from '../src/lib/callNegotiation'; globalThis.negotiation = negotiation;", resolveDir: here, loader: 'ts' },
	bundle: true, format: 'iife', write: false
});
const server = createServer((_, answer) => { answer.setHeader('content-type', 'text/html'); answer.end('<!doctype html><title>One end</title>'); });
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const address = `http://127.0.0.1:${server.address().port}`;

/** One end of a call: a tone, a moving picture, and what the app does with them. */
function oneEnd() {
	const { negotiation: app } = window, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), ink = canvas.getContext('2d');
	setInterval(() => {
		ink.fillStyle = '#246'; ink.fillRect(0, 0, 640, 360);
		ink.fillStyle = '#fff'; ink.fillRect((performance.now() / 4) % 580, 150, 60, 60);
	}, 40);
	const sound = new AudioContext(), tone = sound.createOscillator(), out = sound.createMediaStreamDestination();
	tone.connect(out); tone.start(); void sound.resume();
	const [camera] = canvas.captureStream(24).getVideoTracks(), [voice] = out.stream.getAudioTracks(), stream = new MediaStream([camera]);
	const pc = new RTCPeerConnection(), peer = { pc };
	pc.ontrack = ({ track }) => {
		const player = Object.assign(document.createElement(track.kind), { muted: true, autoplay: true, playsInline: true, srcObject: new MediaStream([track]) });
		document.body.append(player);
		void player.play().catch(() => {});
	};
	/** With every address in it, so nothing else has to go from one end to the other. */
	const whole = async (description) => {
		for (let tries = 0; tries < 200 && (pc.iceGatheringState !== 'complete' || !/a=candidate/.test(pc.localDescription.sdp)); tries++) await wait(25);
		return { ...description, sdp: pc.localDescription.sdp };
	};
	const mayGo = async (active) => {
		for (const { receiver, sender } of pc.getTransceivers()) {
			if (receiver.track.kind !== 'video') continue;
			const settings = sender.getParameters();
			for (const one of settings.encodings ?? []) one.active = active;
			if (settings.encodings?.length) await sender.setParameters(settings);
		}
	};
	const count = async () => {
		const all = { sees: 0, hears: 0, sends: 0, at: performance.now() };
		for (const one of (await pc.getStats()).values()) {
			if (one.type === 'inbound-rtp' && one.kind === 'video') all.sees += one.framesDecoded ?? 0;
			if (one.type === 'inbound-rtp' && one.kind === 'audio') all.hears += one.packetsReceived ?? 0;
			if (one.type === 'outbound-rtp' && one.kind === 'video') all.sends += one.packetsSent ?? 0;
		}
		return all;
	};
	window.end = {
		async begin(places) {
			peer.answersOffer = !places;
			pc.addTrack(voice, new MediaStream([voice]));
			if (places) await app.setPeerCamera(peer, camera, stream);
		},
		offer: async (options) => whole(await app.makeOffer(peer, options)),
		async answer(offer) {
			await app.acceptOffer(peer, offer);
			await app.setPeerCamera(peer, peer.camera === undefined ? camera : peer.camera, stream);
			return whole(await app.makeAnswer(peer));
		},
		take: (answer) => app.acceptAnswer(peer, answer),
		/** Says what the connection then thinks about the picture. Without this last step the browser would go on repeating what got lost of it. */
		async hold() {
			await mayGo(false);
			await app.holdPictures(pc, true);
			return pc.getTransceivers().find(({ receiver }) => receiver.track.kind === 'video').currentDirection;
		},
		async letGo() { await app.holdPictures(pc, false); await mayGo(true); },
		/** Whether the other side has to agree to it. */
		async camera(on) { await app.setPeerCamera(peer, on ? camera : null, stream); return app.offerNeeded(peer); },
		/** Pictures and pieces of sound that came, and packets of pictures that went, in one second. */
		async look() {
			const before = await count();
			await wait(1000);
			const now = await count(), each = (what) => Math.round((now[what] - before[what]) * 1000 / (now.at - before.at));
			return { sees: each('sees'), hears: each('hears'), sends: each('sends') };
		}
	};
}

const kinds = {
	chromium: [chromium, { args: ['--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns', '--allow-loopback-in-peer-connection'],
		...(process.env.WABI_SMOKE_CHROMIUM_PATH ? { executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH } : {}) }],
	firefox: [firefox, { firefoxUserPrefs: { 'media.peerconnection.ice.loopback': true, 'media.peerconnection.ice.obfuscate_host_addresses': false, 'media.autoplay.default': 0 } }]
};
const there = existsSync(firefox.executablePath()) ? ['chromium', 'firefox'] : ['chromium'];
if (there.length === 1) console.log('Firefox is not installed here: Chromium only.');
const open = Object.fromEntries(await Promise.all(there.map(async (name) => [name, await kinds[name][0].launch({ headless: true, ...kinds[name][1] })])));
let failed = 0;

for (const placing of there) for (const answering of there) for (const who of ['the one who called', 'the one who answered']) {
	console.log(`\n${placing} calls ${answering}; ${who} holds the camera back`);
	const pages = [];
	try {
		for (const name of [placing, answering]) {
			const page = await (await open[name].newContext()).newPage();
			pages.push(page);
			await page.goto(address);
			await page.addScriptTag({ content: negotiation });
			await page.evaluate(oneEnd);
		}
		const [first, second] = pages, holder = who === 'the one who called' ? first : second, other = holder === first ? second : first;
		const agree = async (options) => {
			const answer = await second.evaluate((offer) => window.end.answer(offer), await first.evaluate((wanted) => window.end.offer(wanted), options));
			await first.evaluate((description) => window.end.take(description), answer);
		};
		/** Both hear each other, the holder sees the other one, and the other one sees the holder or does not: within ten seconds, for a whole second. */
		const until = async (what, held) => {
			let last;
			for (const end = Date.now() + 10_000; Date.now() < end;) {
				const [mine, theirs] = await Promise.all([holder, other].map((page) => page.evaluate(() => window.end.look())));
				last = { holder: mine, other: theirs };
				if (mine.hears > 30 && theirs.hears > 30 && mine.sees > 5 && (held ? mine.sends === 0 && theirs.sees === 0 : theirs.sees > 5)) return console.log(`  ok    ${what}`);
			}
			failed++;
			console.log(`  FAIL  ${what}: ${JSON.stringify(last)}`);
		};
		const hold = async () => {
			const direction = await holder.evaluate(() => window.end.hold());
			if (direction !== 'recvonly' && direction !== 'inactive') { failed++; console.log(`  FAIL  the picture is held back, but the connection still thinks "${direction}"`); }
		};
		const letGo = () => holder.evaluate(() => window.end.letGo());
		const camera = (on) => holder.evaluate((wanted) => window.end.camera(wanted), on);

		await first.evaluate(() => window.end.begin(true));
		await second.evaluate(() => window.end.begin(false));
		await agree();
		await until('both see and hear each other', false);
		await hold();
		await until('held back: nothing of the picture goes out, and the voices go on', true);
		await letGo();
		await until('let go: the picture is there again', false);

		await hold();
		await agree();
		await hold(); // the app looks every second
		await until('held back, and the two agree on something new meanwhile: still nothing', true);
		await letGo();
		await until('the picture is there again', false);

		await hold();
		await agree({ iceRestart: true });
		await hold();
		await until('held back, and the two look for another way meanwhile: still nothing', true);
		await letGo();
		await until('the picture is there again', false);

		await hold();
		await camera(false);
		if (await camera(true)) { failed++; console.log('  FAIL  the camera goes off and on while it is held back: the other side would have to agree'); }
		await hold();
		await until('the camera goes off and on while it is held back: still nothing', true);
		await letGo();
		await until('the picture is there again', false);
	} catch (error) {
		failed++;
		console.log(`  FAIL  ${String(error?.stack ?? error).slice(0, 800)}`);
	}
	await Promise.all(pages.map((page) => page.context().close().catch(() => {})));
}
await Promise.all(Object.values(open).map((browser) => browser.close()));
server.close();
console.log(failed ? `\nFAILED: ${failed}` : '\nPASS');
process.exit(failed ? 1 : 0);
