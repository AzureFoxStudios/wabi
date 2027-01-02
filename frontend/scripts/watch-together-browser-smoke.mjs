// Watch together, as people use it: the real app and server, several signed-in people and a made-up YouTube
// that loads, stutters and refuses like the real one (made-up-youtube.mjs). Here: the same second for
// everybody, whatever happens to a line or a player, and who may do what. How it looks, and where it
// shows, is in watch-look-browser-smoke.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { linkTo } from './made-up-youtube.mjs';
import { goTo, inParts, together, until, wait, watcher } from './watch-page.mjs';

const spanish = JSON.parse(readFileSync(new URL('../src/lib/i18n/locales/es.json', import.meta.url), 'utf8'));
const app = await startApp(chromium);
const { part, allRight } = inParts(app);
/** A room of its own per part: nothing of the last one is left in it. */
let rooms = 0;
const people = {};
async function room() {
	const name = `films-${++rooms}`;
	const made = await app.api('/channels', { token: people.mira.token, body: { name, channel_type: 'text' } });
	assert.equal(made.status, 200, JSON.stringify(made.body));
	return made.body.id;
}
async function starts(who, channel, video) {
	await who.open(channel);
	await who.view.getByPlaceholder('Paste a YouTube link').fill(linkTo(video));
	await who.button('Start').click();
	await until(`${video} plays`, async () => (await who.state()) === 1);
}
async function joins(who, channel) {
	await who.open(channel);
	await who.button('Join').click();
	await until('it plays for whoever joined', async () => (await who.state()) === 1);
}
const peopleIn = (who) => who.view.locator('.watch-faces .watch-face').count();

try {
	for (const name of ['mira', 'owen', 'nam', 'lea']) people[name] = await app.api.register(name);
	const mira = await watcher(app, people.mira);
	const owen = await watcher(app, people.owen);

	await part('1 who comes late lands at the same second, and nothing asks YouTube before that', async () => {
		const id = await room();
		await goTo(owen.page, id);
		await starts(mira, id, 'nightwalk01');
		const notice = owen.page.locator('[data-watch-notice]');
		await notice.getByText('mira is watching Night walk through the old town, no talking, 1 person').waitFor();
		await owen.page.locator(`[data-channel-id="${id}"]`).getByTitle('Watching together').waitFor();
		await wait(5_000); // what the double counting was: these five seconds again
		assert.deepEqual(owen.tube.asked, [], 'YouTube was asked before Join');
		const jumps = await mira.calls('seekTo');
		await notice.getByRole('button', { name: 'Join' }).click();
		await until('it plays for whoever joined', async () => (await owen.state()) === 1);
		await together('after joining', [mira, owen], { ms: 4_000 });
		// Both hear of it, so both could be wrong by the same.
		assert.equal(await mira.calls('seekTo'), jumps, 'whoever was there first goes on undisturbed');
		assert.ok((await owen.second()) > 5, 'from the middle, not from the start');
		await until('two people', async () => (await peopleIn(mira)) === 2);
		// Watching, this person gets no line about it.
		await owen.button('Beside the chat').click();
		await owen.page.locator('.composer:visible').first().waitFor();
		await wait(600);
		assert.equal(await notice.count(), 0, 'whoever watches gets no line above the messages');
		await owen.page.locator('.stub[data-panel-id="watch"]').click();
		await notice.waitFor();
	});

	await part('4 one pull at the line is one jump, and the arrows add up', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		await joins(owen, id);
		await together('before the jump', [mira, owen]);
		const jumps = () => mira.line.count('watch-press', { action: 'seek' });
		const box = await mira.position.boundingBox();
		const to = (part) => [box.x + box.width * part, box.y + box.height / 2];
		const pull = async (...parts) => {
			await mira.page.mouse.move(...to(parts[0]));
			await mira.page.mouse.down();
			for (const part of parts) await mira.page.mouse.move(...to(part), { steps: 6 });
		};
		await pull(0.02, 0.3, 0.5);
		assert.equal(jumps(), 0, 'nothing goes out while it is pulled');
		assert.match(await mira.position.getAttribute('aria-valuetext'), /^12:\d\d of 24:30$/);
		await mira.page.mouse.up();
		await together('after the jump', [mira, owen], { ms: 6_000 });
		assert.ok(Math.abs((await owen.second()) - 735) < 25, `to the middle, not ${await owen.second()}`);
		assert.equal(jumps(), 1, 'one pull, one jump');

		// Pulled away and back to where it was: the browser says no "change" then, and the handle must not stay in the hand.
		await pull(0.5, 0.7, 0.5);
		await mira.page.mouse.up();
		await wait(300);
		assert.ok(jumps() <= 2);
		const shown = () => mira.position.inputValue().then(Number);
		const before = await shown();
		await until('the line goes on by itself', async () => (await shown()) >= before + 2, 5_000);

		const count = jumps(), here = await mira.second();
		await mira.position.focus();
		for (let i = 0; i < 4; i++) await mira.page.keyboard.press('ArrowRight');
		await until('one jump for four presses', () => jumps() === count + 1, 3_000);
		await wait(900);
		assert.equal(jumps(), count + 1);
		await together('after the arrows', [mira, owen], { ms: 6_000 });
		assert.ok(Math.abs((await owen.second()) - here - 20) < 5, `20 seconds on: ${here} became ${await owen.second()}`);
	});

	await part('play and pause reach everybody, at the same picture', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		await joins(owen, id);
		await together('at first', [mira, owen]);
		await owen.button('Pause').click();
		await until('both stand', async () => (await mira.state()) === 2 && (await owen.state()) === 2);
		await until('at the same picture', async () => Math.abs((await mira.second()) - (await owen.second())) < 0.35, 4_000);
		await mira.button('Play').click();
		await together('after going on', [mira, owen]);
	});

	await part('6 a stutter of five seconds, and a line that needs three for every jump', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		await joins(owen, id);
		await together('at first', [mira, owen]);
		let before = await owen.calls('seekTo');
		await owen.machine('stutter', 5_000);
		await wait(4_500);
		assert.equal(await owen.calls('seekTo'), before, 'left alone while it loads');
		await together('after the stutter', [mira, owen], { ms: 9_000 });
		assert.ok((await owen.calls('seekTo')) - before <= 2, 'one jump, perhaps a second');

		await owen.set({ jumpMs: 3_000 });
		before = await owen.calls('seekTo');
		await mira.position.fill('600');
		await mira.position.blur();
		await together('with a slow line', [mira, owen], { ms: 25_000 });
		assert.ok((await owen.calls('seekTo')) - before <= 3, `${(await owen.calls('seekTo')) - before} jumps on a slow line`);
		await owen.set({ jumpMs: 200 });
	});

	await part('the word about a slow line comes after ten seconds and goes with the trouble', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		await joins(owen, id);
		await together('at first', [mira, owen]);
		const word = owen.view.getByText('Your line is slow. It catches up by itself.');
		await owen.machine('stutter', 13_000);
		await wait(8_000);
		assert.equal(await word.count(), 0, 'not for a short one');
		await word.waitFor({ timeout: 5_000 });
		await together('after the long stutter', [mira, owen], { ms: 15_000 });
		await until('the word is gone', async () => !(await word.count()), 1_500);
	});

	await part('2 fifteen seconds without a line, and back in by itself', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		await joins(owen, id);
		await until('two people', async () => (await peopleIn(mira)) === 2);
		owen.line.cut();
		await until('the other one is gone for the rest', async () => (await peopleIn(mira)) === 1, 8_000);
		await mira.position.fill('900');
		await mira.position.blur();
		await wait(13_000);
		owen.line.mend();
		await until('two people again', async () => (await peopleIn(mira)) === 2, 25_000);
		await together('after the dropped line', [mira, owen], { ms: 8_000 });
		assert.ok((await owen.second()) > 900, 'what happened in between counts too');
	});

	await part('3 and 7 an empty queue, and then another video', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		await joins(owen, id);
		await mira.add('mountains02');
		await owen.view.getByText('Three days over the pass').waitFor();
		await mira.button('Next video').click();
		await until('the next one', async () => (await owen.view.locator('.watch-title').innerText()) === 'Three days over the pass');
		await together('after skipping', [mira, owen]);
		await mira.button('Next video').click();
		await mira.view.getByText('Nothing is playing').waitFor();
		await until('no player left', async () => (await mira.frames()) + (await owen.frames()) === 0);
		await owen.add('short000004');
		await until('a player again', async () => (await mira.state()) === 1 && (await owen.state()) === 1);
		await together('after an empty queue', [mira, owen]);
		// It ends by itself, for everybody, once.
		await mira.add('nightwalk01');
		await mira.add('mountains02');
		await until('the one after the short one', async () => (await owen.view.locator('.watch-title').innerText()).startsWith('Night walk'), 20_000);
		await wait(1_500);
		assert.equal(await mira.view.locator('.watch-queue__row').count(), 1, 'both said it was over, and only one went');
		await together('after the end of one', [mira, owen]);
	});

	await part('5 a phone that locks its screen stops for itself only; a press on the video counts', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		await joins(owen, id);
		await together('at first', [mira, owen]);
		const pressed = () => owen.line.count('watch-press');
		const from = pressed();
		const sight = (state) => owen.page.evaluate((state) => {
			Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
			document.dispatchEvent(new Event('visibilitychange'));
		}, state);
		await sight('hidden');
		await owen.machine('machinePauses');
		await wait(4_000);
		assert.equal(await mira.state(), 1, 'it goes on for the others');
		assert.equal(await owen.state(), 2, 'and the phone is left alone');
		assert.equal(pressed(), from, 'nothing was told to the others');
		await sight('visible');
		await together('after looking again', [mira, owen], { ms: 6_000 });
		// In sight too the machine stops a player (a call comes in): only whoever pressed in the frame meant it.
		await owen.machine('machinePauses');
		await together('after a stop nobody asked for', [mira, owen], { ms: 6_000 });
		assert.equal(pressed(), from);

		await wait(1_200);
		// The player stands before it says so, and somebody looks at it in between: that is still the press.
		await owen.set({ tellsAfterMs: 700 });
		await owen.view.locator('iframe').click();
		await until('a press on the video stops it for both', async () => (await mira.state()) === 2 && (await owen.state()) === 2, 4_000);
		assert.equal(pressed(), from + 1);
		await wait(1_200);
		await owen.view.locator('iframe').click();
		await together('and the next one goes on', [mira, owen], { ms: 6_000 });
	});

	await part('8 a browser that wants a click before there is sound', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		for (const blocked of ['event', 'silent']) {
			const nam = await watcher(app, people.nam, { settings: { blocked } });
			await joins(nam, id);
			const word = nam.view.getByText('The browser starts it without sound.');
			await word.waitFor({ timeout: 5_000 });
			const silent = () => nam.page.evaluate(() => window.__yt.players[0].silent);
			assert.equal(await silent(), true);
			await together(`without sound (${blocked})`, [mira, nam]);
			await nam.view.locator('.watch-word').getByRole('button', { name: 'Sound on' }).click();
			await until('there is sound', async () => !(await silent()));
			await until('and the word is gone', async () => !(await word.count()), 2_000);
			await together('with sound', [mira, nam]);
			await nam.context.close();
		}
	});

	await part('9 YouTube does not come, or this video does not', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		const lea = await watcher(app, people.lea);
		lea.tube.script.comes = false;
		await lea.open(id);
		await lea.button('Join').click();
		await lea.view.getByText("YouTube doesn't load here.").waitFor({ timeout: 20_000 });
		assert.match(await lea.view.getByRole('link', { name: 'Open in YouTube' }).getAttribute('href'), /watch\?v=nightwalk01&t=\d+s$/);
		lea.tube.script.comes = true;
		await lea.button('Try again').click();
		await until('now it comes', async () => (await lea.state()) === 1);
		await together('after trying again', [mira, lea]);

		await mira.add('forbidden05');
		await mira.add('mountains02');
		await lea.view.getByText('Three days over the pass').waitFor();
		await mira.button('Next video').click();
		for (const who of [mira, lea]) await who.view.getByText("This video can't be played here.").waitFor();
		assert.equal(await mira.position.inputValue(), '0', 'no handle at the end of a line that has no length');
		await lea.view.locator('.watch-video').getByRole('button', { name: 'Next video' }).click();
		await until('the one after it', async () => (await mira.state()) === 1 && (await lea.state()) === 1);
		await together('after one that is forbidden', [mira, lea]);

		// The player stumbled, the video is fine: once it gets up by itself, and then there is a button.
		await lea.machine('stumbles');
		await until('it goes on by itself', async () => (await lea.state()) === 1);
		await together('after it stumbled', [mira, lea]);
		await lea.machine('stumbles');
		await lea.view.getByText("YouTube doesn't load here.").waitFor();
		assert.equal(await mira.state(), 1, 'the others go on');
		await lea.button('Try again').click();
		await together('after it stumbled twice', [mira, lea]);
		await lea.context.close();
	});

	await part('11 the channel is taken away in the middle', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		await joins(owen, id);
		await until('two people', async () => (await peopleIn(mira)) === 2);
		// In the panel, which stays when the channel goes.
		await owen.button('Beside the chat').click();
		await until('it plays beside the chat', async () => (await owen.page.locator('.right-panel iframe').count()) === 1);
		const gate = await app.api(`/server-center/channel-gates/${id}`, { token: people.mira.token, method: 'PUT', body: { minRole: 'moderator' } });
		assert.equal(gate.status, 200, JSON.stringify(gate.body));
		await until('no player any more', async () => (await owen.frames()) === 0, 5_000);
		await until('one person', async () => (await peopleIn(mira)) === 1, 5_000);
		assert.equal(await mira.state(), 1);
		await owen.page.locator('.stub[data-panel-id="watch"]').click();
	});

	await part('12 by vote, and by one person', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		await joins(owen, id);
		await together('at first', [mira, owen]);
		await mira.control('By vote');
		await owen.view.getByText('By vote: a button asks the others first.').waitFor();
		await owen.button('Pause').click();
		await owen.view.getByText('owen wants to pause.').waitFor();
		await mira.view.getByText('owen wants to pause.').waitFor();
		assert.equal(await owen.button('Yes').count(), 0, 'whoever asked said yes already');
		assert.equal(await mira.state(), 1, 'nothing happens before the others said something');
		// Another wish doesn't throw this one away.
		await mira.button('Next video').click();
		await mira.view.getByText('One question at a time.').waitFor();
		await mira.button('Yes').click();
		await until('both stand', async () => (await mira.state()) === 2 && (await owen.state()) === 2);
		// And from there it goes on the same way.
		await owen.button('Play').click();
		await mira.view.getByText('owen wants to play on.').waitFor();
		await mira.button('Yes').click();
		await together('after the vote', [mira, owen]);

		await mira.control('mira');
		await owen.view.getByText('mira controls it').waitFor();
		assert.ok(await owen.button('Pause').isDisabled());
		assert.ok(await owen.position.isDisabled());
		// YouTube's own press can't be forbidden; the player goes back to what the room does.
		const from = owen.line.count('watch-press');
		await wait(1_200);
		await owen.view.locator('iframe').click();
		await wait(400); // until the press has arrived
		await together('whatever one presses in the video', [mira, owen], { ms: 8_000 });
		assert.equal(owen.line.count('watch-press'), from);
	});

	await part('13 what goes wrong is said in the language of the page, and goes away', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		await joins(owen, id);
		await app.setLanguage(owen.page, 'es');
		const field = owen.view.locator('.watch-add input');
		await field.fill(linkTo('nightwalk01'));
		await field.press('Enter');
		const said = owen.view.locator('.watch-word--wrong');
		await said.waitFor();
		assert.equal(await said.innerText(), spanish.watch.err_already);
		await until('it goes away', async () => !(await said.count()), 9_000);
		assert.equal(await mira.view.locator('.watch-word--wrong').count(), 0, 'nobody else hears of it');
		await app.setLanguage(owen.page, 'en');
	});

	await part('14 the last one leaves', async () => {
		const id = await room();
		await starts(mira, id, 'nightwalk01');
		await goTo(owen.page, id);
		const notice = owen.page.locator('[data-watch-notice]'), sign = owen.page.locator(`[data-channel-id="${id}"]`).getByTitle('Watching together');
		await notice.waitFor();
		await sign.waitFor();
		await goTo(mira.page, id);
		await until('the line and the sign go', async () => (await notice.count()) + (await sign.count()) === 0, 5_000);
		assert.equal(await mira.frames(), 0);
	});

	allRight();
	console.log('watch-together: everybody at the same second');
} finally {
	await app.stop();
}
