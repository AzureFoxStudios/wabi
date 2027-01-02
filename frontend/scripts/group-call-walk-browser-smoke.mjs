// A walk through a group call: who rings, who comes in late, camera, screen, mute, leaving, reloading, and
// somebody removed from the group or banned during the call.
// Real browser pages, made-up cameras and microphones and an empty server of its own.
//   node scripts/group-call-walk-browser-smoke.mjs
// WABI_CALL_TEST_TRANSPORT picks the Call route of everybody (default: auto, as in a new app).
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

const mode = process.env.WABI_CALL_TEST_TRANSPORT || 'auto';
const lab = await startCallLab(chromium, { mode });
const { step, person, everybody, state, quiet, ringing, decline, reconnects, silenced, end } = callWalk(lab, mode);

try {
	const ann = await person('team_ann'), bob = await person('team_bob'), cat = await person('team_cat'), dan = await person('team_dan');
	const team = [ann, bob, cat];
	// All made-up microphones tick alike. What comes straight from the others the browser takes for an echo, and mutes the own one.
	for (const one of everybody) await one.page.evaluate(async () => (await import('/src/lib/mediaRuntime.ts')).setAudioProcessingMode('studio'));
	const { channelId } = await ann.request('create-group', { groupName: 'Walk group', userIds: [bob.stable, cat.stable, dan.stable] }, 'group-operation-result');
	const start = (one, video = false) => one.call('startGroupCall', channelId, 'Walk group', video, { invitees: [...new Map(everybody.map((other) => [other.stable, other.name]))].filter(([id]) => id !== one.stable).map(([stableUserId, username]) => ({ stableUserId, username })) });
	const inCall = (one, why) => state(one, { inCall: true, mode: 'group', session: `group:${channelId}` }, why);
	const hears = (one, others, why) => Promise.all(others.map((other) => one.hearsInGroup(other, true, why)));
	for (const one of [...team, dan]) await until(`${one.name} has the group`, () => one.page.evaluate(async (id) => {
		const { channels } = await import('/src/lib/channelStore.ts');
		let list; channels.subscribe((next) => { list = next; })();
		return list.some((channel) => channel.id === id);
	}, channelId));

	await step('the starter gives up: every phone stops ringing', async () => {
		await start(ann);
		for (const one of [bob, cat, dan]) await ringing(one, ann);
		await ann.incoming.getByRole('button', { name: 'Cancel' }).click();
		for (const one of [bob, cat, dan]) await quiet(one, 'after the starter gave up');
		await lab.ended(ann);
	});
	await step('the starter stops ringing one person', async () => {
		await start(ann);
		for (const one of [bob, cat, dan]) await ringing(one, ann);
		await ann.call('stopGroupCallRingingTarget', dan.stable);
		await quiet(dan, 'after ann stopped ringing dan');
		await state(bob, { incoming: ann.stable }, 'who still rings');
		await ann.hangUp(); await lab.ended(ann);
		for (const one of [bob, cat]) await quiet(one, 'after ann hung up');
	});
	await step('the connection of a phone breaks while the group rings: it rings on, unless they declined meanwhile', async () => {
		await start(ann);
		for (const one of [bob, cat, dan]) await ringing(one, ann);
		assert.equal(await reconnects(bob), 0, 'the ringing paused');
		await reconnects(cat, { declines: 'away' });
		await ringing(bob, ann); await quiet(cat, 'after declining without a connection');
		await until('ann sees that cat declined', () => ann.page.evaluate(async (cat) => {
			let left; (await import('/src/lib/calling.ts')).groupCallRingingTargets.subscribe((targets) => { left = targets.map((target) => target.stableUserId); })();
			return !left.includes(cat) || left;
		}, cat.stable));
		await bob.answer(); await inCall(bob, 'after answering over a new connection'); await ann.hearsInGroup(bob, true, 'after bob answered over a new connection');
		await reconnects(dan, { declines: 'lost' });
		await until('ann sees that dan declined', () => ann.page.evaluate(async () => {
			let left; (await import('/src/lib/calling.ts')).groupCallRingingTargets.subscribe((targets) => { left = targets.length; })();
			return !left || left;
		}));
		await quiet(dan, 'after a decline that was lost on the way');
		await bob.hangUp(); await ann.hangUp(); await lab.ended(ann, bob);
	});
	await step('somebody leaves while another one is still asked for the microphone: they do not come back on screen', async () => {
		await start(ann);
		for (const one of [bob, cat, dan]) await ringing(one, ann);
		await decline(bob); await dan.answer();
		for (const one of [ann, dan]) await inCall(one, 'after dan answered');
		await cat.page.evaluate(() => {
			const media = navigator.mediaDevices, ask = media.getUserMedia.bind(media);
			media.getUserMedia = async (...wanted) => { await new Promise((allow) => { window.__allow = allow; }); media.getUserMedia = ask; return ask(...wanted); };
		});
		await cat.answer();
		await until('cat is asked for the microphone', () => cat.page.evaluate(() => Boolean(window.__allow)));
		await until('dan reaches out to cat', () => dan.page.evaluate(() => window.__peers.some((pc) => pc.signalingState === 'have-local-offer')));
		await new Promise((resolve) => setTimeout(resolve, 300));
		await dan.hangUp(); await lab.ended(dan);
		await until('ann sees dan leave', async () => !(await ann.inGroup(channelId)).includes(dan.stable) || await ann.inGroup(channelId));
		await cat.page.evaluate(() => window.__allow());
		await inCall(cat, 'after allowing the microphone');
		await cat.hearsInGroup(ann, true, 'after allowing the microphone'); await ann.hearsInGroup(cat, true, 'after cat came in');
		for (const one of [ann, cat]) assert.ok(!(await one.inGroup(channelId)).includes(dan.stable), `${one.name} still shows dan`);
		await cat.hangUp(); await ann.hangUp(); await lab.ended(ann, cat);
	});
	// Direct connections are addressed to a person, not a device, so with "Direct only" two devices of one
	// person cannot both be in a group call. That was so before; it is written down, not tried.
	if (mode !== 'p2p-only') await step('two devices of one person answer at the same moment: nobody is left behind in the call', async () => {
		const other = await person('team_bob', { account: bob.account });
		await start(ann);
		for (const one of [bob, other]) await ringing(one, ann);
		// Not with the button: on the slower device it is gone as soon as the other one has answered.
		await Promise.all([bob, other].map((one) => one.call('answerCall', ann.stable, false, { channelId, channelName: 'Walk group' })));
		for (const one of [bob, other]) await inCall(one, 'after answering on both devices');
		await inCall(ann, 'after bob answered twice'); await ann.hearsInGroup(bob, true, 'after bob answered twice');
		for (const one of [bob, other]) await one.hangUp();
		await until('ann is alone', async () => !(await ann.inGroup(channelId)).includes(bob.stable) || await ann.inGroup(channelId));
		await ann.hangUp(); await lab.ended(ann); await other.context.close();
		for (const one of [cat, dan]) if ((await one.state()).incoming) await decline(one);
	});
	/** What somebody has on the screen of the open call: a picture, a face, and whether words stand at it. */
	const shows = (one, wanted, why) => until(`the screen of ${one.name}, ${why}`, async () => {
		const seen = Object.fromEntries(await one.page.locator('.media-tile').evaluateAll((all) => all.map((tile) => {
			const video = tile.querySelector('video:not([hidden])');
			return [tile.querySelector('.name > span').textContent, `${!video ? 'face' : video.videoWidth ? 'picture' : 'nothing yet'}${tile.querySelector('.away') ? ' and words' : ''}`];
		})));
		return Object.entries(wanted).every(([name, what]) => seen[name] === what) || seen;
	});
	const later = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
	// A camera that was on when two people met in the call comes straight as well, also after it was off; any other one only comes through the server.
	if (mode === 'auto') await step('a video call in the group: a weak way through the server takes only the picture that comes that way', async () => {
		await start(ann, true);
		for (const one of [bob, cat, dan]) await ringing(one, ann);
		await decline(dan);
		await bob.answer(); await inCall(bob, 'after answering with a camera'); await ann.seesInGroup(bob, 'camera', true, 'with a camera from the start');
		await cat.call('answerCall', ann.stable, false, { channelId, channelName: 'Walk group' }); await inCall(cat, 'after answering without a camera');
		await cat.camera(); await ann.seesInGroup(cat, 'camera', true, 'after cat switched a camera on');
		await cat.camera(); await ann.seesInGroup(cat, 'camera', false, 'after cat switched the camera off');
		await cat.camera(); await ann.seesInGroup(cat, 'camera', true, 'after cat switched it on again');
		// It came up by itself, but not for somebody who answered with sound only.
		assert.deepEqual((await cat.screen({ open: false })).people, [], 'the screen of cat, who answered without a camera');
		await shows(ann, { [bob.name]: 'picture', [cat.name]: 'picture' }, 'before');
		const server = (trouble) => ann.page.evaluate(async ({ channelId, others, trouble }) => {
			const { tellTrouble } = await import('/src/lib/pictureTrouble.ts');
			window.__server ??= { viewSessionId: channelId };
			for (const key of ['own:pictures', ...others.map((id) => `${id}:camera`)]) tellTrouble(window.__server, key, trouble);
		}, { channelId, others: [bob.stable, cat.stable], trouble });
		await server('off');
		await shows(ann, { [cat.name]: 'face and words' }, 'with a weak way through the server');
		await until('ann reads that only some of it is missing', async () => {
			const words = await ann.page.locator('.call-weak-line p').allTextContents();
			return /Some of what the others show/.test(words[0]) || words;
		});
		await later(3);
		await shows(ann, { [bob.name]: 'picture', [cat.name]: 'face and words' }, 'three seconds later');
		await server(null);
		// The menu of a tile. The profile comes beside the call, on a phone in front of it, and the call goes on.
		for (const size of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
			await ann.page.setViewportSize(size);
			await ann.press('openChannelCallPanel');
			const tile = ann.page.locator('.media-tile').filter({ hasText: bob.name });
			await tile.locator('.thing-dots').click();
			const menu = ann.page.locator('[role=menu]');
			assert.deepEqual(await menu.locator('[role^=menuitem]').allInnerTexts(), ['Make biggest', 'Fill the window', 'Show all of the picture', 'Move', 'View profile']);
			await menu.getByRole('menuitem', { name: 'View profile' }).click();
			const profile = ann.page.locator('.profile-panel').filter({ hasText: bob.name }).first();
			await profile.waitFor();
			await later(1);
			if (process.env.WABI_SMOKE_SCREENSHOTS) await ann.page.screenshot({ path: `${process.env.WABI_SMOKE_SCREENSHOTS}/call-profile-${size.width}.png` });
			const { x, y, width } = await profile.boundingBox();
			assert.ok(await ann.page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('.profile-panel'), [x + width / 2, y + 60]), 'the profile can be seen');
			await inCall(ann, 'with a profile open');
		}
		await ann.page.setViewportSize({ width: 1280, height: 800 });
		for (const one of team) await one.hangUp();
		await lab.ended(...team);
	});
	if (mode === 'auto') await step('a video call in the group between two homes: nothing comes straight, and both still see each other', async () => {
		await cat.apart(true);
		await start(ann, true);
		for (const one of [bob, cat, dan]) await ringing(one, ann);
		await decline(bob); await decline(dan);
		await cat.answer(); await inCall(cat, 'after answering with a camera');
		const words = (one) => one.page.locator('.call-head').evaluate((head) => head.querySelector('.call-head__status')?.textContent ?? 'none');
		const both = async (why) => {
			await shows(ann, { [cat.name]: 'picture' }, why); await shows(cat, { [ann.name]: 'picture' }, why);
			for (const one of [ann, cat]) assert.equal(await words(one), 'none', `the call of ${one.name} doesn't say it is connecting, ${why}`);
		};
		await both('at the beginning');
		// A tile that waits for the straight way gives up after about four seconds.
		await later(6);
		await both('six seconds later');
		assert.ok(await ann.page.evaluate(() => window.__peers.every((pc) => pc.connectionState !== 'connected')), 'something came straight after all');
		await cat.apart(false);
		for (const one of [ann, cat]) await one.hangUp();
		await lab.ended(ann, cat);
	});
	await step('a group rings everybody; one declines, two answer, three talk', async () => {
		await start(ann);
		for (const one of [bob, cat, dan]) await ringing(one, ann);
		await decline(dan); await quiet(dan, 'after declining the group call');
		await bob.answer(); await inCall(bob, 'after answering'); await inCall(ann, 'after bob answered');
		await cat.answer(); await inCall(cat, 'after answering');
		for (const one of team) await hears(one, team.filter((other) => other !== one), 'three in the call');
	});
	await step('camera and screen reach everybody in the group', async () => {
		await bob.camera();
		for (const one of [ann, cat]) await one.seesInGroup(bob, 'camera', true, 'after bob switched the camera on');
		await cat.camera();
		for (const one of [ann, bob]) await one.seesInGroup(cat, 'camera', true, 'after cat switched the camera on too');
		await bob.camera();
		for (const one of [ann, cat]) await one.seesInGroup(bob, 'camera', false, 'after bob switched the camera off');
		await ann.call('startScreenShare');
		for (const one of [bob, cat]) await one.seesInGroup(ann, 'screen', true, 'while ann shares the screen');
		await ann.call('stopScreenShare');
		for (const one of [bob, cat]) await one.seesInGroup(ann, 'screen', false, 'after ann stopped sharing');
	}, { fresh: false });
	await step('the connection of somebody who shares the screen breaks: one press shows it again', async () => {
		const again = ann.page.getByRole('button', { name: 'Share again' });
		const seen = (shown, why) => Promise.all([bob, cat].map((one) => one.seesInGroup(ann, 'screen', shown, why)));
		await ann.call('startScreenShare'); await seen(true, 'before the connection breaks');
		await reconnects(ann); await seen(false, 'after it broke');
		await again.click(); await seen(true, 'after "Share again"');
		await again.waitFor({ state: 'detached' });
		await ann.call('stopScreenShare'); await seen(false, 'after ann stopped sharing again');
		for (const one of team) await hears(one, team.filter((other) => other !== one), 'after the break');
	}, { fresh: false });
	await step('mute in the group', async () => {
		await bob.press('toggleMute');
		await Promise.all([ann, cat].map((one) => one.hearsInGroup(bob, false, 'while bob is muted')));
		await bob.press('toggleMute');
		await Promise.all([ann, cat].map((one) => one.hearsInGroup(bob, true, 'after bob unmuted')));
	}, { fresh: false });
	const goes = (one, people, why) => until(`the voice of ${one.name} goes straight to ${people}, ${why}`, () => one.page.evaluate(async (people) => {
		const sent = () => Promise.all(window.__peers.map(async (pc) => pc.connectionState !== 'connected' ? 0 :
			[...(await pc.getStats()).values()].find((item) => item.type === 'outbound-rtp' && item.kind === 'audio')?.packetsSent ?? 0));
		const before = await sent();
		await new Promise((resolve) => setTimeout(resolve, 1500));
		const now = (await sent()).filter((count, i) => count > before[i]).length;
		return now === people || now;
	}, people));
	if (mode === 'auto') await step('each voice goes out once: straight only to somebody whose app plays nothing that comes from the server', async () => {
		for (const one of team) await goes(one, 0, 'while everybody hears it through the server');
		for (const one of team) await hears(one, team.filter((other) => other !== one), 'through the server');
		// The browser takes the sound away from the page, as a phone does while somebody rings.
		await ann.page.evaluate(async () => {
			const { ctx } = (await import('/src/lib/callAudioGraph.ts')).ensureCallAudioGraph();
			window.__sound = Object.assign(ctx, { resume: async () => {} });
			await ctx.suspend();
		});
		for (const one of [bob, cat]) await goes(one, 1, 'while nothing from the server is heard at ann');
		await hears(ann, [bob, cat], 'straight');
		await ann.page.evaluate(async () => { delete window.__sound.resume; await window.__sound.resume(); });
		for (const one of [bob, cat]) await goes(one, 0, 'after the sound of ann is back');
		await hears(ann, [bob, cat], 'through the server again');
	}, { fresh: false });
	if (mode === 'auto') await step('the line of one person to the server stands still and nobody is told: everybody goes on hearing everybody', async () => {
		await cat.page.evaluate(async () => {
			const { ws } = (await import('/src/lib/socketConnection.ts')).getSocket().io.engine.transport, { onmessage, send } = ws, came = [], left = [];
			// Only the heartbeat of the connection itself gets through: without it the connection would end somewhere in this step.
			ws.onmessage = (event) => event.data === '2' ? onmessage.call(ws, event) : came.push(event);
			ws.send = (...words) => words[0] === '3' ? send.apply(ws, words) : left.push(words);
			window.__lineGoesOn = async () => {
				Object.assign(ws, { onmessage, send });
				for (const words of left) ws.send(...words);
				for (const event of came) ws.onmessage(event);
				return (await import('/src/lib/socketConnection.ts')).getSocket().io.engine.transport.ws === ws;
			};
		});
		await goes(cat, 2, 'while her line to the server stands still');
		for (const one of [ann, bob]) await goes(one, 1, 'while the line of cat to the server stands still');
		await hears(cat, [ann, bob], 'straight');
		for (const one of [ann, bob]) await hears(one, [cat], 'straight');
		assert.ok(await cat.page.evaluate(() => window.__lineGoesOn()), 'the connection of cat is another one by now');
		for (const one of team) await goes(one, 0, 'after the line of cat goes on');
		for (const one of team) await hears(one, team.filter((other) => other !== one), 'after the line of cat goes on');
	}, { fresh: false });
	await step('joining later: the one who declined comes in with a camera, and nothing lies over the call', async () => {
		await dan.page.evaluate(async () => (await import('/src/lib/layoutStoreRightPanel.ts')).closeRightPanel());
		await dan.page.mouse.move(1100, 30); // "Video call" is up there, and a panel that slides in under the pointer stays
		await start(dan, true);
		await inCall(dan, 'after joining later');
		await hears(dan, team, 'after joining later'); for (const one of team) await hears(one, [dan], 'after dan joined later');
		await dan.page.locator('.call-head').waitFor();
		assert.equal(await dan.page.locator('[data-call-leave]').first().evaluate((leave) => {
			const { x, y, width, height } = leave.getBoundingClientRect(), there = document.elementFromPoint(x + width / 2, y + height / 2);
			return leave.contains(there) ? 'nothing' : String(there?.className);
		}), 'nothing', 'what lies over "Leave" on the screen of dan');
		await dan.camera();
	}, { fresh: false });
	await step('the one who started it leaves; the others go on', async () => {
		await ann.hangUp(); await lab.ended(ann);
		await hears(bob, [cat, dan], 'after ann left'); await hears(cat, [bob], 'after ann left');
	}, { fresh: false });
	await step('reloading leaves the group call; the others go on; coming back works', async () => {
		await cat.page.reload(); await cat.ready(); await quiet(cat, 'after reloading');
		await hears(bob, [dan], 'after cat reloaded');
		await start(cat); await inCall(cat, 'after coming back');
		await hears(cat, [bob, dan], 'after coming back'); await hears(bob, [cat], 'after cat came back');
	}, { fresh: false });
	await step('removed from the group during the call: out at once, the others go on', async () => {
		const expectedRevision = await ann.page.evaluate(async (id) => (await import('/src/lib/groupAccess.ts')).groupMembership.revision(id), channelId);
		await ann.request('kick-group-member', { channelId, targetUserId: cat.stable, expectedRevision }, 'group-operation-result');
		await quiet(cat, 'after being removed');
		await until('cat has no connection left', () => cat.page.evaluate(() => window.__peers.every((pc) => pc.connectionState === 'closed')));
		await hears(bob, [dan], 'after cat was removed');
		await start(cat).catch(() => undefined); // refused
		await quiet(cat, 'after trying to come back');
		await until('nobody shows cat in the call', async () => !(await bob.inGroup(channelId)).includes(cat.stable) || await bob.inGroup(channelId));
	}, { fresh: false });
	await step('banned during a group call: out at once, the others go on', async () => {
		await ringing(ann, cat); // cat came back and that rang everybody who had left
		await ann.answer(); await inCall(ann, 'after answering again');
		await hears(ann, [bob, dan], 'with ann again');
		await ann.emit('admin-ban-user', { targetUserId: dan.account.id, reason: 'walk' });
		await until('nobody shows dan in the call', async () => !(await bob.inGroup(channelId)).includes(dan.stable) || await bob.inGroup(channelId));
		await silenced(dan);
		await hears(ann, [bob], 'after dan was banned'); await hears(bob, [ann], 'after dan was banned');
	}, { fresh: false });
	await step('the last two leave, one by closing the tab', async () => {
		await bob.context.close();
		await until('ann is alone', async () => (await ann.inGroup(channelId)).filter((id) => id !== ann.stable).length === 0 || await ann.inGroup(channelId));
		await ann.hangUp(); await lab.ended(ann);
	});
} finally { await lab.stop(); }
end();
