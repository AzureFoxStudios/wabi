#!/usr/bin/env node
// Proof with a real browser: two pages that may only use the relay keep
// talking after their relay password ran out.
//
//   node frontend/scripts/turn-relay-lifetime-browser-proof.mjs [--seconds 660] [--password-seconds 30] [--transport udp|tcp]
//
// The browser renews its relay connection after about 9 minutes and the
// permission after about 4, so only a run of 11 minutes (the default) shows
// both renewals after the password ran out. A shorter run says so.
// Exit 0: proved. 1: a step failed. 77: coturn is missing, nothing was proved.
import { createRequire } from 'node:module';
import { coturnVersion, mintCredential, SKIPPED, SKIP_TEXT, startCoturn } from '../../scripts/lib/local-coturn.mjs';

const option = (name, fallback) => { const at = process.argv.indexOf(name); return at < 0 ? fallback : process.argv[at + 1]; };
const seconds = Number(option('--seconds', 660));
const passwordSeconds = Number(option('--password-seconds', 30));
const transport = option('--transport', 'udp');
if (!(seconds > passwordSeconds + 10) || !(passwordSeconds >= 10) || !['udp', 'tcp'].includes(transport)) { console.error('Wrong option; see the top of this file.'); process.exit(2); }
const version = coturnVersion();
if (!version) { console.error(SKIP_TEXT); process.exit(SKIPPED); }
const { chromium } = createRequire(import.meta.url)('playwright');

const relay = await startCoturn();
let browser;
const check = (condition, step) => { if (!condition) throw new Error(step); };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const started = Date.now();
const age = () => `${Math.round((Date.now() - started) / 1000)} s`;
try {
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-background-timer-throttling'] });
	console.log(`coturn ${version}, Chromium ${browser.version()}, to the relay over ${transport}`);
	const people = [];
	for (const name of ['a', 'b']) {
		const page = await (await browser.newContext()).newPage();
		// A page without a server: nothing but the browser's own WebRTC. Chromium
		// gives the microphone only to a secure page, so 127.0.0.1 is answered here.
		await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `<title>${name}</title>` }));
		await page.goto('http://127.0.0.1/');
		await page.evaluate(() => {
			window.peers = {}; window.got = {}; window.candidates = {}; window.gatherErrors = {};
			window.config = (relay, password) => ({ iceTransportPolicy: 'relay', iceServers: [{ urls: [`turn:${relay.host}:${relay.port}?transport=${relay.transport}`], ...password }] });
			window.make = async (id, config, withData) => {
				const pc = new RTCPeerConnection(config);
				peers[id] = pc; got[id] = []; candidates[id] = []; gatherErrors[id] = [];
				pc.onicecandidate = event => { if (event.candidate?.candidate) candidates[id].push(event.candidate.toJSON()); };
				pc.onicecandidateerror = event => gatherErrors[id].push(event.errorCode);
				const listen = channel => { pc.line = channel; channel.onmessage = event => got[id].push(event.data); };
				if (withData) listen(pc.createDataChannel('talk')); else pc.ondatachannel = event => listen(event.channel);
				window.mic ??= await navigator.mediaDevices.getUserMedia({ audio: true });
				for (const track of mic.getTracks()) pc.addTrack(track, mic);
			};
			// The description is sent when the browser has finished looking for candidates.
			window.gathered = pc => pc.iceGatheringState === 'complete' ? null : new Promise(resolve => pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && resolve()));
			window.stats = async id => {
				const all = [...(await peers[id].getStats()).values()];
				const transport = all.find(item => item.type === 'transport' && item.selectedCandidatePairId);
				const pair = all.find(item => item.id === transport?.selectedCandidatePairId);
				return { audio: all.find(item => item.type === 'inbound-rtp' && item.kind === 'audio')?.packetsReceived ?? 0,
					kinds: pair ? [pair.localCandidateId, pair.remoteCandidateId].map(id => all.find(item => item.id === id)?.candidateType) : [] };
			};
		});
		people.push(page);
	}
	const [a, b] = people;
	const where = { host: relay.host, port: relay.port, transport };
	const passwordFor = (user, life) => mintCredential(relay.secret, user, Math.floor(Date.now() / 1000) + life);
	const make = (page, id, password, withData) => page.evaluate(([id, where, password, withData]) => make(id, config(where, password), withData), [id, where, password, withData]);
	const offer = (page, id, options) => page.evaluate(async ([id, options]) => { const pc = peers[id]; await pc.setLocalDescription(await pc.createOffer(options)); await gathered(pc); return pc.localDescription.toJSON(); }, [id, options]);
	const answer = (page, id, description) => page.evaluate(async ([id, description]) => { const pc = peers[id]; await pc.setRemoteDescription(description); await pc.setLocalDescription(await pc.createAnswer()); await gathered(pc); return pc.localDescription.toJSON(); }, [id, description]);
	const accept = (page, id, description) => page.evaluate(([id, description]) => peers[id].setRemoteDescription(description), [id, description]);
	const connected = page => id => page.waitForFunction(id => peers[id].connectionState === 'connected' && peers[id].line?.readyState === 'open', id, { timeout: 60_000 });
	let number = 0;
	const talk = async (id, step) => {
		for (const [from, to] of [[a, b], [b, a]]) {
			const text = `line ${++number}`;
			await from.evaluate(([id, text]) => peers[id].line.send(text), [id, text]);
			await to.waitForFunction(([id, text]) => got[id].includes(text), [id, text], { timeout: 30_000 }).catch(() => { throw new Error(`${step}: a message did not arrive at ${age()}`); });
		}
	};
	const sound = async (id, step) => {
		const before = await Promise.all(people.map(page => page.evaluate(id => stats(id), id)));
		// Asked again and again from here: waitForFunction takes the promise of an async check for a yes.
		await Promise.all(people.map(async (page, at) => {
			for (const end = Date.now() + 30_000; (await page.evaluate(id => stats(id), id)).audio <= before[at].audio + 20;) {
				if (Date.now() > end) throw new Error(`${step}: sound stopped at ${age()}`);
				await pause(300);
			}
		}));
	};
	const viaRelay = async id => { for (const page of people) check((await page.evaluate(id => stats(id), id)).kinds.join() === 'relay,relay', 'the call does not run through the relay, so this proves nothing'); };

	const old = [passwordFor(1, passwordSeconds), passwordFor(2, passwordSeconds)];
	const expiry = Date.now() + (passwordSeconds + 1) * 1000;
	await make(a, 'call', old[0], true); await make(b, 'call', old[1], false);
	await accept(a, 'call', await answer(b, 'call', await offer(a, 'call')));
	await connected(a)('call'); await connected(b)('call');
	await viaRelay('call'); await talk('call', 'start'); await sound('call', 'start');
	check(Date.now() < expiry, 'this computer was too slow: the password ran out before the call stood. Try a larger --password-seconds');
	console.log(`  ${age()}: call stands, both sides through the relay; passwords run out at ${passwordSeconds} s`);
	let said = 0;
	while (Date.now() - started < seconds * 1000) {
		await talk('call', 'open call'); await sound('call', 'open call'); await viaRelay('call');
		check((await a.evaluate(() => peers.call.connectionState)) === 'connected', `the call was no longer connected at ${age()}`);
		if (Date.now() - started > said) { console.log(`  ${age()}: messages and sound arrive both ways`); said += 60_000; }
		await pause(Math.min(5000, seconds * 100));
	}
	check(Date.now() > expiry, 'the run ended before the password ran out');
	const renewals = relay.renewals();
	if (seconds >= 600) {
		check(renewals >= 2, `the relay's log shows ${renewals} renewals instead of one for each side`);
		console.log(`  ${age()}: the relay's log shows ${renewals} renewed relay connections`);
	}

	// A new call with the expired password gets no relay address.
	await make(a, 'late', old[0], true); await offer(a, 'late');
	const late = await a.evaluate(() => ({ found: candidates.late.length, errors: gatherErrors.late }));
	check(late.found === 0 && late.errors.includes(401), `a new connection with the expired password found ${late.found} relay addresses (errors ${late.errors})`);
	console.log(`  ${age()}: a new connection with the expired password is refused (401)`);

	// What Wabi does when the caller switches a camera on inside a call: the caller
	// offers again on the open connection, the other side answers with a new
	// connection and a fresh password.
	await make(b, 'again', passwordFor(2, 600), false);
	await a.evaluate(() => { peers.again = peers.call; got.again = got.call; });
	await accept(a, 'again', await answer(b, 'again', await offer(a, 'again')));
	await b.waitForFunction(() => peers.again.connectionState === 'connected', null, { timeout: 60_000 }).catch(() => { throw new Error('a renewed offer inside the open call did not connect after the password ran out'); });
	await sound('again', 'renewed offer');
	await viaRelay('again');
	console.log(`  ${age()}: a renewed offer inside the open call connects, with the caller's old password`);

	// Wabi never does an ICE restart. This records what one would need.
	await make(a, 'restart', passwordFor(1, 15), true); await make(b, 'restart', passwordFor(2, 600), false);
	await accept(a, 'restart', await answer(b, 'restart', await offer(a, 'restart')));
	await connected(a)('restart'); await pause(17_000);
	await a.evaluate(() => { candidates.restart = []; });
	const stale = await offer(a, 'restart', { iceRestart: true });
	check(!/ typ relay/.test(stale.sdp) && (await a.evaluate(() => candidates.restart.length)) === 0, 'an ICE restart with the expired password found a relay address');
	await talk('restart', 'after the refused restart');
	await a.evaluate(() => peers.restart.setLocalDescription({ type: 'rollback' }));
	await a.evaluate(([where, password]) => peers.restart.setConfiguration(config(where, password)), [where, passwordFor(1, 600)]);
	await accept(a, 'restart', await answer(b, 'restart', await offer(a, 'restart', { iceRestart: true })));
	await pause(3000); await talk('restart', 'after the restart with a fresh password'); await sound('restart', 'after the restart with a fresh password');
	console.log(`  ${age()}: an ICE restart needs a fresh password first (setConfiguration); with it the call goes on`);
	console.log(seconds >= 600 ? 'PROVED: a browser call through the relay outlives its password, renewals included.'
		: 'PROVED FOR A SHORT CALL ONLY: this run was too short for the browser to renew its relay connection. Leave --seconds out for that.');
} catch (error) {
	console.error(`FAILED: ${error.message}\n--- end of the relay's log ---\n${relay.log()}`);
	process.exitCode = 1;
} finally {
	await browser?.close();
	await relay.stop();
}
