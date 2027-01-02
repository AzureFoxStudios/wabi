// Who is in a call stands on everybody's screen, with name, picture and the mark of who speaks, also when the call goes over
// the server. Bob's app has no connections from browser to browser, as the Linux app: a call with him never goes another way.
// Dan has a made-up line, so that they can be in another network all at once.
// Real browser pages, made-up cameras and microphones and an empty server of its own.
//   node scripts/call-people-browser-smoke.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

const lab = await startCallLab(chromium, { mode: 'auto', talk: true });
const { step, person, ringing, decline, reconnects, end } = callWalk(lab, 'auto');

try {
	const ann = await person('people_ann'), bob = await person('people_bob', { direct: false }), cat = await person('people_cat'), dan = await person('people_dan', { line: {} });
	/** `others` and nobody else stand on the screen next to this person themselves. */
	const shows = (one, others, why, more = () => true) => until(`${one.name} sees ${others.map((other) => other.name).join(' and ') || 'nobody else'} on the call screen, ${why}`, async () => {
		const screen = await one.screen(), people = screen.people.filter((shown) => shown.name !== 'You' && shown.name !== one.name);
		return (others.length === people.length && others.every((other) => people.some((shown) => shown.name === other.name)) && more(screen, people)) || screen;
	});
	const speaks = (one, other, why, others = [other]) => shows(one, others, why, (_, people) => {
		const shown = people.find((person) => person.name === other.name);
		return shown.speaking === true && !shown.muted;
	});

	/**
	 * The mark stays between two words. When two sides switched it off for each other it came or went 18 to 33 times.
	 * A busy machine swallows a word of the made-up voice now and then, and the mark goes and comes back: up to 4 times so far.
	 */
	const steady = async (one, other) => {
		const changes = await one.markChanges(other);
		console.log(`        the mark on ${other.name} came or went ${changes} times in four seconds on ${one.name}'s screen`);
		assert.ok(changes < 10, `the mark on ${other.name} came or went ${changes} times in four seconds on ${one.name}'s screen`);
	};

	await step('a call of two: each sees the other, by name, and who speaks', async () => {
		await lab.connect(ann, bob);
		for (const [one, other] of [[ann, bob], [bob, ann]]) {
			await shows(one, [other], 'after the answer', (screen, people) => screen.title === `Call with ${other.name}` && screen.count === '2 people' && people[0].says !== 'Disconnected');
			await speaks(one, other, 'while the other one speaks');
		}
	});
	await step('the camera of the other one is on the screen, and off it again', async () => {
		await bob.camera();
		await shows(ann, [bob], 'after bob switched the camera on', (_, people) => people[0].moves === true);
		await bob.camera();
		await shows(ann, [bob], 'after bob switched the camera off', (_, people) => !('moves' in people[0]));
		await ann.hangUp(); await lab.ended(ann, bob);
	}, { fresh: false });
	/** A group of Ann's. Returns how one of them calls the others, and its room. */
	const group = async (...members) => {
		const { channelId } = await ann.request('create-group', { groupName: 'People', userIds: members.map((one) => one.stable) }, 'group-operation-result'), everybody = [ann, ...members];
		for (const one of everybody) await until(`${one.name} has the group`, () => one.page.evaluate(async (id) => (await import('/src/lib/groupAccess.ts')).groupMembership.revision(id) !== null, channelId));
		return { channelId, start: (one, video = false) => one.call('startGroupCall', channelId, 'People', video, { invitees: everybody.filter((other) => other !== one).map((other) => ({ stableUserId: other.stable, username: other.name })) }) };
	};
	const { channelId, start } = await group(bob, cat);
	await step('a group call: who comes later sees also somebody who is muted and has just lost the connection', async () => {
		await start(ann);
		for (const one of [bob, cat]) await ringing(one, ann);
		await decline(cat); await bob.answer();
		for (const [one, other] of [[ann, bob], [bob, ann]]) await shows(one, [other], 'after bob answered');
		await bob.press('toggleMute');
		await reconnects(bob);
		await shows(bob, [ann], 'with a new connection');
		await start(cat);
		for (const [one, ...others] of [[ann, bob, cat], [bob, ann, cat], [cat, ann, bob]]) await shows(one, others, 'after cat came too', (screen) => screen.count === '3 people');
	});
	// Ann and Cat hear each other twice, over the server and from browser to browser, and only one of the two is played.
	await step('who speaks in a group call is marked, and the mark does not flicker, also after they left and came back', async () => {
		await cat.hangUp(); await shows(ann, [bob], 'after cat left');
		await start(cat);
		for (const [one, other] of [[ann, cat], [cat, ann]]) {
			await speaks(one, other, 'after cat came back', [other, bob]);
			await steady(one, other);
		}
	}, { fresh: false });
	await step('two connections break, one right after the other: everybody is back on every screen', async () => {
		await ann.page.evaluate(async ({ channelId, id }) => {
			const { callSessions } = await import('/src/lib/callSessionManager.ts');
			window.isGone = new Promise((resolve) => callSessions.subscribe((calls) => {
				if (!calls.get(channelId)?.participants.some((one) => one.userId === id)) resolve();
			}));
		}, { channelId, id: bob.stable });
		const bobIsBack = reconnects(bob);
		await Promise.race([ann.page.evaluate(() => window.isGone), new Promise((_, reject) => setTimeout(reject, 20_000, new Error("bob did not leave ann's list")))]);
		await reconnects(ann); await bobIsBack;
		for (const [one, ...others] of [[ann, bob, cat], [bob, ann, cat], [cat, ann, bob]]) await shows(one, others, 'with new connections');
		await bob.hangUp();
		for (const [one, other] of [[ann, cat], [cat, ann]]) await shows(one, [other], 'after bob left');
		await cat.hangUp(); await ann.hangUp(); await lab.ended(ann, bob, cat);
	}, { fresh: false });
	let room;
	await step('a voice room: who speaks is marked', async () => {
		room = await lab.room(ann, bob, cat, dan);
		await ann.enter(room); await bob.enter(room);
		for (const [one, other] of [[ann, bob], [bob, ann]]) await speaks(one, other, 'in the voice room');
		await until('ann sees the mark on their own name', async () => {
			const screen = await ann.screen();
			return screen.people.some((shown) => shown.name === ann.name && shown.speaking) || screen;
		});
		await steady(ann, ann);
	});
	await step('a call out of the room: Cancel is there while it rings, its bar and its Leave are about it, and it has the camera for itself', async () => {
		// In a room somebody with a picture stands there twice, once with their name only.
		const roomSees = (wanted, why) => until(`bob ${wanted ? 'sees' : 'does not see'} ann's camera in the room, ${why}`, async () => {
			const { people } = await bob.screen(), pictures = people.filter((shown) => shown.name === ann.name && 'moves' in shown);
			return (wanted ? pictures.some(({ moves }) => moves) : !pictures.length) || people;
		});
		for (const video of [false, true]) {
			const what = video ? 'a video call' : 'a call without pictures';
			await ann.camera();
			await roomSees(true, `before ${what}`);
			await ann.ring(cat, video);
			await ann.incoming.getByRole('button', { name: 'Cancel' }).waitFor();
			await cat.answer();
			await cat.sees(ann, { sound: true, camera: video ? 'moving' : 'none' }, `in ${what}`);
			await ann.page.locator('.call-head__title, .docked-channel').filter({ hasText: `Call with ${cat.name}` }).waitFor(); // and not the room, whose window she looked at before
			await roomSees(false, `while ann is in ${what}`);
			await ann.page.locator('.docked-leave, .call-dock [data-call-leave]').click(); await lab.ended(cat);
			const { videoOff, inCall, mode } = await ann.state();
			assert.deepEqual({ videoOff, inCall, mode }, { videoOff: true, inCall: true, mode: 'channel' }, `after ${what} the camera is off and the room goes on`);
			await roomSees(false, `after ${what}`);
		}
	}, { fresh: false });
	// By then something else stands in the place of the key: the Leave of the room, or Send under the folded bar.
	await step('Leave pressed twice, or a moment after the other one has hung up: the press too many reaches nothing, and the room goes on', async () => {
		for (const [first, leave] of [[ann, '.call-dock [data-call-leave]'], [cat, '.call-dock [data-call-leave]'], [ann, '.docked-leave']]) {
			await ann.ring(cat); await ringing(cat, ann); await cat.answer();
			await ann.page.locator('.call-head__title').filter({ hasText: `Call with ${cat.name}` }).waitFor();
			if (leave === '.docked-leave') await ann.page.getByRole('button', { name: 'Minimize call' }).click();
			await ann.page.locator(leave).waitFor();
			await ann.page.evaluate(async (leave) => {
				const { callSessions } = await import('/src/lib/callSessionManager.ts');
				const { left, top, width, height } = document.querySelector(leave).getBoundingClientRect(), x = left + width / 2, y = top + height / 2;
				const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
				window.pressThere = () => document.elementFromPoint(x, y).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX: x, clientY: y }));
				const over = new Promise((resolve) => callSessions.subscribe((calls) => { if ([...calls.values()].every(({ kind }) => kind === 'channel')) resolve(); }));
				window.reached = over.then(() => wait(100)).then(async () => {
					let reached = null;
					document.addEventListener('click', ({ target }) => { reached = target.outerHTML.slice(0, 150); }, { capture: true, once: true });
					window.pressThere(); await wait(500);
					return reached;
				});
			}, leave);
			await (first === ann ? ann.page.evaluate(() => window.pressThere()) : cat.hangUp());
			const why = `${first === ann ? 'two presses' : 'a press just after cat had hung up'} (${leave})`;
			assert.equal(await ann.page.evaluate(() => window.reached), null, why);
			const { inCall, mode } = await ann.state();
			assert.deepEqual({ inCall, mode }, { inCall: true, mode: 'channel' }, `the room after ${why}`);
			await lab.ended(cat);
		}
	}, { fresh: false });
	// The server notices up to 45 seconds later that the connection from the old network is gone. Until then it lists Dan with both.
	await step('somebody in the room is in another network all at once: everybody has them once, and the last picture of their screen goes', async () => {
		await dan.enter(room); await dan.camera(); await dan.call('startScreenShare');
		for (const one of [ann, bob]) await one.sees(dan, { sound: true, camera: 'moving', screenShown: true }, 'before');
		const told = [ann, bob, cat].map((one) => [one, one.console.length]);
		await ann.page.evaluate(async (id) => {
			const socket = (await import('/src/lib/socketConnection.ts')).getSocket();
			const hears = (word) => new Promise((resolve) => socket.on(word, ({ userId }) => { if (userId === id) resolve(); }));
			window.hearsOfDan = { back: hears('voice-channel-user-joined'), left: hears('voice-channel-user-left') };
		}, dan.stable);
		dan.line.elsewhere();
		await ann.page.evaluate(() => window.hearsOfDan.back);
		await cat.enter(room);
		const everybodyOnce = async (why) => {
			for (const one of [ann, bob, cat]) {
				await one.sees(dan, { sound: true, camera: 'moving', screenShown: false }, why);
				await until(`${one.name} has everybody on the call screen once, ${why}`, async () => {
					// Somebody with a picture has a second tile for it.
					const screen = await one.screen(), names = screen.people.filter((shown) => !('moves' in shown)).map((shown) => shown.name).sort();
					return names.join() === [ann, bob, cat, dan].map((other) => other.name).sort().join() || screen;
				});
			}
			for (const [one, from] of told) assert.deepEqual(one.console.slice(from).filter((line) => line.startsWith('pageerror')), [], `the page of ${one.name} broke, ${why}`);
		};
		await everybodyOnce('with both connections');
		await ann.page.evaluate(() => window.hearsOfDan.left);
		await everybodyOnce('after the server gave up the old one');
		for (const one of [ann, bob, cat, dan]) await one.leave(room);
	});
	// Every connection of a phone that leaves the Wi-Fi breaks, also those straight to others. In the phone network nobody gets through to it straight.
	await step('a phone leaves the Wi-Fi in a straight call of two: it goes on through the server, and the last picture of the screen goes', async () => {
		await lab.connect(ann, dan, true); await ann.call('startScreenShare');
		await dan.sees(ann, { sound: true, camera: 'moving', screen: true }, 'at first');
		assert.equal((await dan.state()).route, 'p2p', 'the way of the call');
		dan.line.elsewhere({ reached: false });
		for (const one of [ann, dan]) await until(`${one.name} is in the call through the server`, async () => { const now = await one.state(); return (now.route === 'wabidb' && now.connection === 'connected') || now; }, 40_000);
		await ann.sees(dan, { sound: true, camera: 'moving' }, 'in the phone network');
		await dan.sees(ann, { sound: true, camera: 'moving', screenShown: false }, 'in the phone network', 40_000);
		await ann.hangUp(); await lab.ended(ann, dan);
	});
	await step('a phone leaves the Wi-Fi in a group, with its screen shared: everybody sees and hears everybody, and the screen goes', async () => {
		dan.line.elsewhere(); await dan.ready();
		const { start } = await group(cat, dan);
		await start(ann, true);
		for (const one of [cat, dan]) { await ringing(one, ann); await one.answer(); }
		const allPictures = async (why) => {
			for (const [one, ...others] of [[ann, cat, dan], [cat, ann, dan], [dan, ann, cat]]) await shows(one, others, why, (_, people) => people.every((shown) => shown.moves));
		};
		await allPictures('at first');
		await dan.call('startScreenShare');
		for (const one of [ann, cat]) await one.sees(dan, { sound: true, screenShown: true }, 'at first');
		dan.line.elsewhere({ reached: false });
		for (const one of [ann, cat]) await one.sees(dan, { sound: true, screenShown: false }, 'in the phone network');
		await allPictures('in the phone network');
	});
} finally { await lab.stop(); }
end();
