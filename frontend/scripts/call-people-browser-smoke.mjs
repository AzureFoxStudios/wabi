// Who is in a call stands on everybody's screen, with name, picture and the mark of who speaks, also when the call goes over
// the server. Bob's app has no connections from browser to browser, as the Linux app: a call with him never goes another way.
// Real browser pages, made-up cameras and microphones and an empty server of its own.
//   node scripts/call-people-browser-smoke.mjs
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

const lab = await startCallLab(chromium, { mode: 'auto' });
const { step, person, ringing, decline, reconnects, end } = callWalk(lab, 'auto');

try {
	const ann = await person('people_ann'), bob = await person('people_bob', { direct: false }), cat = await person('people_cat');
	/** `others` and nobody else stand on the screen next to this person themselves. */
	const shows = (one, others, why, more = () => true) => until(`${one.name} sees ${others.map((other) => other.name).join(' and ') || 'nobody else'} on the call screen, ${why}`, async () => {
		const screen = await one.screen(), people = screen.people.filter((shown) => shown.name !== 'You' && shown.name !== one.name);
		return (others.length === people.length && others.every((other) => people.some((shown) => shown.name === other.name)) && more(screen, people)) || screen;
	});
	const speaks = (one, other, why) => shows(one, [other], why, (_, people) => people[0].speaking === true);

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
	await step('a group call: who comes later sees also somebody who is muted and has just lost the connection', async () => {
		const { channelId } = await ann.request('create-group', { groupName: 'People', userIds: [bob.stable, cat.stable] }, 'group-operation-result');
		const start = (one) => one.call('startGroupCall', channelId, 'People', false, { invitees: [ann, bob, cat].filter((other) => other !== one).map((other) => ({ stableUserId: other.stable, username: other.name })) });
		for (const one of [ann, bob, cat]) await until(`${one.name} has the group`, () => one.page.evaluate(async (id) => (await import('/src/lib/groupAccess.ts')).groupMembership.revision(id) !== null, channelId));
		await start(ann);
		for (const one of [bob, cat]) await ringing(one, ann);
		await decline(cat); await bob.answer();
		for (const [one, other] of [[ann, bob], [bob, ann]]) await shows(one, [other], 'after bob answered');
		await bob.press('toggleMute');
		await reconnects(bob);
		await shows(bob, [ann], 'with a new connection');
		await start(cat);
		for (const [one, ...others] of [[ann, bob, cat], [bob, ann, cat], [cat, ann, bob]]) await shows(one, others, 'after cat came too', (screen) => screen.count === '3 people');
		await bob.hangUp();
		for (const [one, other] of [[ann, cat], [cat, ann]]) await shows(one, [other], 'after bob left');
		await cat.hangUp(); await ann.hangUp(); await lab.ended(ann, bob, cat);
	});
	await step('a voice room: who speaks is marked', async () => {
		const room = await lab.room(ann, bob);
		await ann.enter(room); await bob.enter(room);
		for (const [one, other] of [[ann, bob], [bob, ann]]) await speaks(one, other, 'in the voice room');
		await until('ann sees the mark on their own name', async () => {
			const screen = await ann.screen();
			return screen.people.some((shown) => shown.name === ann.name && shown.speaking) || screen;
		});
	});
} finally { await lab.stop(); }
end();
