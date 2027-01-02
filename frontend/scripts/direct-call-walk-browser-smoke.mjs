// A walk through direct calls: ring, answer, decline, no answer, busy, mute, deafen, other devices, hanging
// up, a server that restarts, closing the tab, reloading, signing out, a guest, and somebody banned during
// the call.
// Real browser pages, made-up cameras and microphones and an empty server of its own.
//   node scripts/direct-call-walk-browser-smoke.mjs
// WABI_CALL_TEST_TRANSPORT picks the Call route of everybody (default: auto, as in a new app).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

const mode = process.env.WABI_CALL_TEST_TRANSPORT || 'auto';
const lab = await startCallLab(chromium, { mode });
const { step, person, state, quiet, ringing, decline, reconnects, between, silenced, end } = callWalk(lab, mode);
/** Another tab of the same person, signed in the same way. */
const secondTab = (one) => person(one.name, { account: one.account });

try {
	const ann = await person('walk_ann'), bob = await person('walk_bob'), eve = await person('walk_eve');

	await step('decline: the caller is told, both are free again', async () => {
		await ann.ring(bob);
		await ringing(bob, ann);
		await state(ann, { outgoing: 'ringing' }, 'while it rings');
		await decline(bob);
		await state(ann, { notice: /declined/ }, 'after bob declined');
		await lab.ended(ann); await quiet(bob, 'after declining');
	});
	await step('the caller gives up: the ringing stops', async () => {
		await ann.ring(bob);
		await ringing(bob, ann);
		await ann.incoming.getByRole('button', { name: 'Cancel' }).click();
		await quiet(bob, 'after ann gave up'); await lab.ended(ann);
	});
	await step('no answer: the caller is told, the ringing stops', async () => {
		await ann.ring(bob);
		await ringing(bob, ann);
		await until('ann is told that nobody answered', async () => /No answer/.test((await ann.state()).notice ?? ''), 40_000);
		await quiet(bob, 'after nobody answered'); await lab.ended(ann);
	});
	await step('busy: a third person is told, the call goes on', async () => {
		await lab.connect(ann, bob);
		await eve.ring(bob);
		await state(eve, { notice: /already in another call/, outgoing: null }, 'calling somebody who is in a call');
		await ann.sees(bob, { sound: true }, 'after the busy call'); await bob.sees(ann, { sound: true }, 'after the busy call');
		await lab.ended(eve);
	});
	await step('on a phone: the room keeps its message box while the call is small, and none of the two lies on the other', async () => {
		const { page } = ann, wide = page.viewportSize(), phone = { width: 390, height: 664 };
		const box = page.locator('.chat-container textarea.composer__input'), bar = page.locator('.docked-bar'), said = page.locator('.chat-container .message');
		const picture = async (name) => { if (process.env.WABI_SMOKE_SCREENSHOTS) await page.screenshot({ path: join(process.env.WABI_SMOKE_SCREENSHOTS, `${name}.png`) }); };
		const inOrder = async (when) => {
			await bar.waitFor(); await box.waitFor();
			await until(`from top to bottom the newest message, the message box and the call, ${when}`, async () => {
				const [newest, field, call] = await Promise.all([said.last(), page.locator('.chat-container .composer'), bar].map((one) => one.boundingBox()));
				return (newest.y + newest.height <= field.y + 1 && field.y + field.height <= call.y + 1 && call.y + call.height <= phone.height + 1) || { newest, field, call };
			});
		};
		await page.setViewportSize(phone);
		await page.evaluate(async () => {
			let rooms; (await import('/src/lib/channelStore.ts')).channels.subscribe((all) => { rooms = all; })();
			await (await import('/src/lib/channelNavigation.ts')).openChannel(rooms.find(({ type }) => type === 'text').id);
		});
		await bar.waitFor();
		await box.fill(`and this goes to the room${'\nline by line'.repeat(30)}`); await box.press('Enter');
		await said.filter({ hasText: 'and this goes to the room' }).waitFor();
		await inOrder('with the call small');
		await picture('phone-small-call');
		// Then the call comes up over the room, as it does for a shared screen, while a picture goes up and ann writes.
		let goOn; const held = new Promise((resolve) => { goOn = resolve; });
		await page.route(/\/upload\/resumable\/chunk/, async (route) => { await held; await route.continue(); });
		await page.locator('.chat-container [data-media-input]').setInputFiles(fileURLToPath(new URL('../test/fixtures/place/photo.png', import.meta.url)));
		await page.locator('.chat-container .composer__send--ready').click();
		await box.fill('half a wor');
		const field = await box.elementHandle();
		await ann.press('openChannelCallPanel');
		await box.waitFor({ state: 'hidden' });
		assert.ok(await field.evaluate((one) => document.activeElement !== one), 'the field under the call lets go of the cursor');
		await picture('phone-open-call');
		goOn();
		await said.filter({ has: page.locator('img[alt="photo.png"]') }).waitFor({ state: 'attached' });
		await ann.press('dismissChannelCallPanel');
		await inOrder('after the call was open');
		assert.ok(await box.evaluate((now, before) => now === before && now.value === 'half a wor', field), 'the same field with the same words');
		await bar.getByRole('button', { name: 'Open' }).click();
		await box.waitFor({ state: 'hidden' });
		await ann.press('dismissChannelCallPanel');
		await page.setViewportSize(wide);
		await ann.sees(bob, { sound: true }, 'after all that');
	});
	await step('mute: no sound arrives, and it comes back', async () => {
		await ann.press('toggleMute');
		await bob.sees(ann, { sound: false }, 'while ann is muted'); await ann.sees(bob, { sound: true }, 'while ann is muted');
		await ann.press('toggleMute');
		await bob.sees(ann, { sound: true }, 'after ann unmuted');
	});
	await step('deafen: nothing is played, the own microphone is off, and it comes back', async () => {
		await bob.press('toggleDeafen');
		await state(bob, { deafened: true, muted: true }, 'after deafening');
		// Over a direct connection an audio element plays; through the server the app's own sound output does.
		await until('bob hears nothing', () => bob.page.evaluate(async () => {
			const played = [...document.querySelectorAll('.remote-audio-sink audio')];
			const output = (await import('/src/lib/callAudioGraph.ts')).ensureCallAudioGraph();
			return played.every((audio) => audio.muted) && (played.length > 0 || output.master.gain.value < 0.001);
		}));
		await ann.sees(bob, { sound: false }, 'while bob is deafened');
		await bob.press('toggleDeafen'); await bob.press('toggleMute');
		await state(bob, { deafened: false, muted: false }, 'after hearing again');
		await ann.sees(bob, { sound: true }, 'after bob hears and speaks again');
	});
	await step('another microphone, then another camera, during the call', async () => {
		await ann.device('audioinput');
		await bob.sees(ann, { sound: true }, 'with another microphone');
		await ann.camera(); await bob.sees(ann, { camera: 'moving' }, 'with the first camera');
		const picked = await ann.device('videoinput');
		await ann.camera(); await ann.camera();
		await bob.sees(ann, { camera: 'moving', sound: true }, 'with another camera');
		const sent = await ann.page.evaluate(async () => {
			let throughServer; (await import('/src/lib/callingVideoState.ts')).selectedLocalVideo.subscribe((streams) => { throughServer = streams.get('camera')?.getVideoTracks() ?? []; })();
			const tracks = [...window.__peers.flatMap((pc) => pc.getSenders()).map(({ track }) => track), ...throughServer];
			return tracks.filter((track) => track?.kind === 'video' && track.readyState === 'live').map((track) => track.getSettings().deviceId);
		});
		assert.deepEqual(sent, [picked], 'the camera that was picked');
	});
	await step('hanging up, each side', async () => {
		await bob.hangUp(); await lab.ended(ann, bob);
		await lab.connect(bob, ann); await bob.hangUp(); await lab.ended(ann, bob);
	});
	await step('for a moment the app has no connection at all: giving up, declining and hanging up count at once', async () => {
		const gone = (one, why) => state(one, { inCall: false, session: null, incoming: null, outgoing: null, microphone: 0 }, why);
		await ann.ring(bob); await ringing(bob, ann);
		await between(ann, '.incoming-call-modal .reject-btn'); await gone(ann, 'after giving up');
		await lab.ended(ann); await quiet(bob, 'after ann gave up'); await ann.ready();
		await ann.ring(bob); await ringing(bob, ann);
		await between(bob, '.incoming-call-modal .reject-btn'); await gone(bob, 'after declining');
		await bob.ready(); await lab.ended(ann); await quiet(bob, 'after declining, with a connection again');
		await lab.connect(ann, bob);
		await between(ann, '.docked-leave, .call-dock [data-call-leave]'); await gone(ann, 'after hanging up');
		await lab.ended(ann, bob); await ann.ready();
	});
	await step('both ring each other at the same moment: nobody is stuck', async () => {
		// Both are told, or the slower one sees the other's ring in place of the own call and can answer it.
		await Promise.all([ann.ring(bob), bob.ring(ann)].map((start) => start.catch((error) => assert.match(error.message, /already active or ringing/))));
		const rings = (one, other, from) => one.outgoing === 'ringing' && other.incoming === from.stable && !other.outgoing;
		let left;
		await until('both are free again, or one can answer the other', async () => {
			const [a, b] = [await ann.state(), await bob.state()];
			left = rings(a, b, ann) ? bob : rings(b, a, bob) ? ann : null;
			return Boolean(left) || (!a.outgoing && !b.outgoing && !a.incoming && !b.incoming) || [a, b];
		});
		if (left) {
			await left.answer();
			await ann.sees(bob, { sound: true }, 'after both rang'); await bob.sees(ann, { sound: true }, 'after both rang');
			await ann.hangUp();
		}
		await lab.ended(ann, bob);
		await lab.connect(ann, bob); await ann.hangUp(); await lab.ended(ann, bob);
	});
	await step('somebody rings while the own call is just starting: that ring is not lost', async () => {
		// Bob's microphone takes a second to start, and ann rings in that second.
		await bob.page.evaluate(() => {
			const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
			navigator.mediaDevices.getUserMedia = async (wanted) => { navigator.mediaDevices.getUserMedia = open; await new Promise((resolve) => setTimeout(resolve, 1000)); return open(wanted); };
		});
		const starting = bob.ring(ann).catch(() => undefined);
		await ann.ring(bob);
		await starting;
		await ringing(bob, ann); await state(ann, { outgoing: 'ringing', incoming: null }, 'after ringing somebody who was about to call');
		await until('the microphone of bob is off again', async () => (await bob.state()).microphone === 0);
		await bob.answer();
		await ann.sees(bob, { sound: true }, 'after bob answered'); await bob.sees(ann, { sound: true }, 'after bob answered');
		await ann.hangUp(); await lab.ended(ann, bob);
	});
	// Through the server there is no such agreement.
	if (mode !== 'wabidb') await step('hanging up in the middle of an agreement: the next call connects', async () => {
		// The browser never finishes a step on a connection that is closed under it.
		for (const [one, other, during] of [[ann, bob, 'setLocalDescription'], [bob, ann, 'setRemoteDescription']]) {
			await one.page.evaluate(async (during) => {
				const { endCall } = await import('/src/lib/calling.ts'), socket = (await import('/src/lib/socketConnection.ts')).getSocket();
				const real = RTCPeerConnection.prototype[during];
				RTCPeerConnection.prototype[during] = function (...args) {
					RTCPeerConnection.prototype[during] = real;
					const answer = real.apply(this, args);
					endCall(socket);
					return answer;
				};
			}, during);
			await ann.ring(bob); await bob.answer();
			await lab.ended(ann, bob);
			await lab.connect(ann, bob); await other.camera();
			await one.sees(other, { camera: 'moving', sound: true }, `in the call after ${one.name} hung up during ${during}`);
			await one.hangUp(); await lab.ended(ann, bob);
		}
	});
	if (mode === 'auto') await step('the server connection breaks while the call moves to the server: it still arrives there', async () => {
		// Another tab keeps ann present, as her old connection does until the server notices.
		const tab = await secondTab(ann);
		await lab.connect(ann, bob);
		await ann.page.evaluate(async () => {
			const socket = (await import('/src/lib/socketConnection.ts')).getSocket();
			socket.emit = () => socket; // nothing she says gets through any more
			setTimeout(() => socket.io.engine.close(), 1000);
		});
		for (const [one, other] of [[ann, bob], [bob, ann]]) await one.page.evaluate(async (id) => (await import('/src/lib/calling_impl_core.ts')).handleDirectRouteChange(id, 'wabidb'), other.stable);
		await ann.sees(bob, { sound: true }, 'through the server', 40_000); await bob.sees(ann, { sound: true }, 'through the server', 40_000);
		await state(ann, { route: 'wabidb' }, 'after the move');
		await ann.hangUp(); await lab.ended(ann, bob); await tab.context.close();
	});
	await step('a video call that was refused leaves no camera on', async () => {
		await ann.page.evaluate(() => {
			const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
			window.__cameras = [];
			navigator.mediaDevices.getUserMedia = async (wanted) => {
				if (wanted.video) { navigator.mediaDevices.getUserMedia = open; await new Promise((resolve) => setTimeout(resolve, 3000)); }
				const stream = await open(wanted); window.__cameras.push(...stream.getVideoTracks()); return stream;
			};
		});
		const starting = ann.ring(eve, true).catch(() => undefined);
		await ann.page.waitForTimeout(500);
		await bob.ring(ann); await ringing(ann, bob); await ann.answer();
		await starting;
		await bob.sees(ann, { camera: 'none', sound: true }, 'after her own video call was refused');
		assert.deepEqual(await ann.page.evaluate(() => window.__cameras.map((track) => track.readyState)), ['ended'], 'the camera is off');
		await ann.hangUp(); await lab.ended(ann, bob);
	});
	await step('a screen shown in one call can be shown in the next', async () => {
		for (let call = 1; call <= 2; call++) {
			await lab.connect(ann, bob);
			await ann.call('startScreenShare');
			await bob.sees(ann, { screen: true, sound: true }, `in call ${call}`);
			await (call === 1 ? ann : bob).hangUp(); await lab.ended(ann, bob);
			for (const one of [ann, bob]) await until(`${one.name} has closed every connection`, () => one.page.evaluate(() => window.__peers.every((pc) => pc.connectionState === 'closed')));
		}
	});
	await step('a video call shows its pictures on both sides by itself, and stays folded for whoever folds it', async () => {
		const pictureOf = (other, why) => (one) => until(`${one.name} sees ${other.name} without opening the call, ${why}`, async () => {
			const { people } = await one.screen({ open: false });
			return people.some((shown) => shown.name === other.name && shown.moves) || people;
		});
		await lab.connect(ann, bob, true);
		await pictureOf(bob, 'who called')(ann); await pictureOf(ann, 'who answered')(bob);
		await ann.page.getByRole('button', { name: 'Minimize call' }).click();
		await bob.camera(); await bob.camera();
		await ann.sees(bob, { camera: 'moving' }, 'after his camera was off and on');
		assert.deepEqual((await ann.screen({ open: false })).people, [], 'ann folded the call, and it came up again');
		await ann.hangUp(); await lab.ended(ann, bob);
		await lab.connect(ann, bob); await ann.camera();
		await bob.sees(ann, { camera: 'moving' }, 'in a call that began without pictures');
		for (const one of [ann, bob]) assert.deepEqual((await one.screen({ open: false })).people, [], `a call without pictures came up over what ${one.name} was reading`);
		await ann.hangUp(); await lab.ended(ann, bob);
	});
	await step('the connection breaks while a screen is shared: one press shows it again', async () => {
		const again = ann.page.getByRole('button', { name: 'Share again' });
		// Another tab keeps ann present, as her old connection does until the server notices.
		const tab = await secondTab(ann);
		await lab.connect(ann, bob);
		await ann.call('startScreenShare');
		await bob.sees(ann, { screen: true, sound: true }, 'at first');
		assert.equal(await again.count(), 0, 'offered while the screen is shown');
		await reconnects(ann);
		await bob.sees(ann, { screen: false, screenShown: false, sound: true }, 'after the connection broke: not its last picture either');
		await again.click();
		await bob.sees(ann, { screen: true, sound: true }, 'after "Share again"');
		await again.waitFor({ state: 'detached' });
		await ann.hangUp(); await lab.ended(ann, bob); await tab.context.close();
	});
	await step('the server restarts while it rings: the ringing stops', async () => {
		await ann.ring(bob); await ringing(bob, ann);
		await lab.server.restart();
		await quiet(bob, 'after the restart'); await lab.ended(ann);
		await Promise.all([ann, bob, eve].map((one) => one.ready()));
	});
	if (mode === 'wabidb') await step('the server restarts during a call through it: the two hear and see each other again, and one hangs up for both', async () => {
		await lab.connect(ann, bob, true);
		await lab.server.restart();
		await Promise.all([ann, bob, eve].map((one) => one.ready()));
		for (const [one, other] of [[ann, bob], [bob, ann]]) await one.sees(other, { sound: true, camera: 'moving' }, 'after the restart', 40_000);
		await ann.hangUp(); await lab.ended(ann, bob);
		assert.equal((await bob.state()).notice, null);
	});
	if (mode === 'auto') await step('the server restarts during a direct call and one hangs up: the other is not left alone in it', async () => {
		await lab.connect(ann, bob);
		await lab.server.restart();
		await Promise.all([ann, bob, eve].map((one) => one.ready()));
		await bob.sees(ann, { sound: true }, 'after the restart');
		await ann.hangUp(); await lab.ended(ann);
		await until('bob is told that ann is not there', async () => /no longer answers/.test((await bob.state()).notice ?? ''), 90_000);
		await lab.ended(bob);
	});
	await step('reloading during a call ends it for both', async () => {
		await lab.connect(ann, bob);
		await bob.page.reload(); await bob.ready();
		await lab.ended(ann); await quiet(bob, 'after reloading');
		await lab.connect(ann, bob); await ann.hangUp(); await lab.ended(ann, bob);
	});
	await step('the caller closes the tab while it rings', async () => {
		const gone = await person('walk_gone');
		await gone.ring(bob); await ringing(bob, gone);
		await gone.context.close();
		await quiet(bob, 'after the caller went away');
	});
	await step('closing the tab during a call ends it for the other', async () => {
		const gone = await person('walk_gone2');
		await lab.connect(ann, gone);
		await gone.context.close();
		await lab.ended(ann);
	});
	await step('two devices of one person: one answers, the other stops ringing and stays out', async () => {
		const other = await secondTab(bob);
		await ann.ring(bob);
		await ringing(bob, ann); await ringing(other, ann);
		await bob.answer();
		await ann.sees(bob, { sound: true }, 'answered on one of two devices'); await bob.sees(ann, { sound: true }, 'answered on one of two devices');
		await quiet(other, 'after the other device answered');
		assert.equal(await other.page.evaluate(() => window.__peers.length), 0, 'the other device made a connection to the call');
		await ann.camera(); await bob.sees(ann, { camera: 'moving', sound: true }, 'with another device open');
		await bob.hangUp(); await lab.ended(ann, bob);
		await ann.ring(bob); await ringing(other, ann); await decline(other);
		await lab.ended(ann); await quiet(bob, 'after the other device declined'); await quiet(other, 'after declining');
		await other.context.close();
	});
	await step('the connection of a phone is replaced while it rings, and another device is opened: both ring, and it can be answered', async () => {
		// Another tab keeps bob present, as his old connection does until the server notices.
		const tab = await secondTab(bob);
		await ann.ring(bob); await ringing(bob, ann);
		assert.equal(await reconnects(bob), 0, 'the ringing paused');
		const late = await secondTab(bob);
		await ringing(late, ann); await ringing(bob, ann);
		await bob.answer();
		await ann.sees(bob, { sound: true }, 'answered over a new connection'); await bob.sees(ann, { sound: true }, 'answered over a new connection');
		await quiet(tab, 'after bob answered'); await quiet(late, 'after bob answered');
		await ann.hangUp(); await lab.ended(ann, bob);
		await tab.context.close(); await late.context.close();
	});
	for (const [declines, when] of [['away', 'while the connection is away'], ['lost', 'on a connection that is gone, which the app has not noticed yet']]) {
		await step(`declined ${when}: the caller is told, and it does not ring again`, async () => {
			const tab = await secondTab(bob);
			await ann.ring(bob); await ringing(bob, ann); await ringing(tab, ann);
			await reconnects(bob, { declines });
			await state(ann, { notice: /declined/ }, `after bob declined ${when}`);
			await lab.ended(ann); await quiet(bob, `after declining ${when}`); await quiet(tab, 'after bob declined');
			// The next call of the same person rings.
			await ann.ring(bob); await ringing(bob, ann); await ringing(tab, ann);
			await decline(bob); await lab.ended(ann); await quiet(tab, 'after bob declined the next call');
			await tab.context.close();
		});
	}
	await step('a guest answers a member, and cannot call', async () => {
		const open = await lab.api('/admin/policies/auth_policy', { token: ann.account.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } });
		assert.equal(open.status, 200, 'the owner lets guests in');
		const guest = await person('walk_guest', { guest: true });
		await lab.connect(ann, guest);
		await guest.camera(); await ann.sees(guest, { camera: 'moving', sound: true }, 'from a guest');
		await guest.hangUp(); await lab.ended(ann, guest);
		await guest.ring(ann).catch(() => undefined);
		await state(guest, { outgoing: null, inCall: false, notice: /Guests cannot call/ }, 'after a guest tried to call');
		await quiet(ann, 'after a guest tried to call');
	});
	await step('signing out during a call ends it for both, with the microphone off', async () => {
		const leaver = await person('walk_leaver');
		await lab.connect(bob, leaver);
		await leaver.page.getByRole('button', { name: 'Settings', exact: true }).click();
		await leaver.page.locator('.settings-signout').click();
		await leaver.page.getByRole('alertdialog').getByRole('button', { name: 'Sign out' }).click();
		await silenced(leaver); await lab.ended(bob);
	});
	await step('banned during a direct call: it ends for both, with the microphone off', async () => {
		await lab.connect(bob, eve);
		await ann.emit('admin-ban-user', { targetUserId: eve.account.id, reason: 'walk' });
		await lab.ended(bob); await silenced(eve);
	});
} finally { await lab.stop(); }
end();
