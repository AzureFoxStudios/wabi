// Two independent local accounts exercise the actual Settings upload and saved message.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import JSZip from 'jszip';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openSettings } from './smoke-shell.mjs';

if (process.env.WABI_E2E_URL) throw new Error('Only a disposable local Authority is allowed');
const shots = await mkdtemp((process.env.WABI_E2E_SHOTS ?? tmpdir()) + '/wabi-upload-');
const checks = [], errors = [];
const ok = message => { console.log('ok  ' + message); checks.push(message); };
const app = await startApp(chromium);
const asset = name => readFile(new URL('../static/stickers/parcel-pals/' + name, import.meta.url));
let owner, peer;
const field = tab => tab.locator('.chat-container .composer__input');
const sticker = tab => tab.locator('.sticker-player').last();
async function room(tab) {
	await tab.getByText('workshop', { exact: true }).first().click();
	await field(tab).waitFor();
}
try {
	const solo = await app.api.register('author');
	const duo = await app.api.register('listener');
	const reply = await app.api('/channels', { token: solo.token, body: { name: 'workshop', channel_type: 'text' } });
	assert.ok(reply.status < 300);
	const sender = await app.device({ deviceScaleFactor: 1 });
	const listener = await app.device({ deviceScaleFactor: 1, reducedMotion: 'reduce' });
	for (const device of [sender, listener]) device.on('weberror', event => { errors.push(event.error().message); console.error(event.error().stack); });
	await listener.addInitScript(() => {
		window.plays = [];
		const original = AudioBufferSourceNode.prototype.start;
		AudioBufferSourceNode.prototype.start = function (...args) {
			const result = original.apply(this, args);
			const cue = this.buffer;
			window.plays.push({
				length: cue.duration, state: this.context.state, rate: cue.sampleRate,
				peak: cue.getChannelData(0).reduce((a, b) => Math.max(a, Math.abs(b)), 0)
			});
			return result;
		};
	});
	owner = await app.tab(sender, solo);
	peer = await app.tab(listener, duo);
	await room(owner);
	await room(peer);
	await owner.bringToFront();
	const settings = await openSettings(owner, 'Emojis');
	const form = settings.locator('section[aria-labelledby="emoji-add-title"]');
	await form.getByRole('radio', { name: 'Sticker', exact: true }).click();
	await form.locator('input[accept^="image"]').setInputFiles({ name: 'landing.webp', mimeType: 'image/webp', buffer: await asset('airmail.webp') });
	await form.getByRole('radio', { name: 'Play once' }).click();
	const wav = form.locator('input[accept*=".wav"]');
	const add = form.getByRole('button', { name: 'Add sticker', exact: true });
	await wav.setInputFiles({ name: 'bad.wav', mimeType: 'audio/wav', buffer: Buffer.from('bad') });
	await form.getByRole('alert').waitFor();
	assert(await add.isDisabled());
	const tea = { name: 'tea.wav', mimeType: 'audio/wav', buffer: await asset('tea.wav') };
	await wav.setInputFiles(tea);
	await form.locator('audio').waitFor();
	await form.getByRole('button', { name: 'Remove sound' }).click();
	await form.locator('audio').waitFor({ state: 'detached' });
	await wav.setInputFiles(tea);
	await form.locator('audio').waitFor();
	await form.locator('.emoji-fields input').last().fill('Couriers');
	await owner.screenshot({ path: shots + '/01-attach.png' });
	await add.click();
	await form.getByRole('status').filter({ hasText: 'Added sticker' }).waitFor();
	ok('Settings rejects bad WAV, allows preview and removal, and uploads image, loop choice and sound together');

	const folder = form.locator('.emoji-fields input').last();
	await folder.fill('Cou');
	await owner.locator('.suggestions [role=option]').filter({ hasText: 'Couriers' }).first().waitFor();
	await folder.press('Tab');
	assert.equal(await folder.inputValue(), 'Couriers');
	await owner.keyboard.press('Escape');
	await settings.waitFor({ state: 'hidden' });
	await field(owner).fill(':sticker/land');
	await owner.locator('.suggestions [role=option]').first().waitFor();
	await field(owner).press('Enter');
	assert.equal(await field(owner).inputValue(), ':sticker/landing: ');
	await field(owner).press('Enter');
	await sticker(owner).getByRole('button', { name: 'Replay with sound' }).waitFor();
	await owner.waitForSelector('.sticker-player[data-playing=true]');
	await owner.waitForSelector('.sticker-player[data-playing=false]');
	ok('folder choices insert on Tab, a standalone token sends on the next Enter and one-shot playback ends');
	await peer.bringToFront();
	const sound = sticker(peer).getByRole('button', { name: 'Replay with sound' });
	await sound.waitFor();
	await sticker(peer).locator('img').evaluate(el => el.decode());
	assert.equal(await sticker(peer).getAttribute('data-playing'), 'false');
	assert.deepEqual(await peer.evaluate(() => window.plays), []);
	await peer.reload();
	await room(peer);
	await sound.waitFor();
	assert.deepEqual(await peer.evaluate(() => window.plays), []);
	await sound.click();
	await peer.waitForFunction(() => window.plays.length === 1);
	const [played] = await peer.evaluate(() => window.plays);
	assert.equal(played.rate, 24000);
	assert.equal(played.state, 'running');
	assert(played.peak > .02 && played.peak <= .5 && Math.abs(played.length - 1.48) < .04);
	await peer.screenshot({ path: shots + '/02-play.png' });
	ok('a second account renders a motion-free poster and can replay the stored 24 kHz cue after reload');
	// Only use the ZIP generated by expressions-browser-smoke on another
	// disposable Authority, never an external archive or a live catalog.
	if (process.env.WABI_SMOKE_STICKER_PACK) {
		const zip = await JSZip.loadAsync(await readFile(process.env.WABI_SMOKE_STICKER_PACK), { checkCRC32: true });
		const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
		const images = await Promise.all(manifest.items.map(async item => ({
			name: item.name + '.webp', mimeType: 'image/webp', buffer: await zip.file(item.file).async('nodebuffer')
		})));
		assert.equal(images.length, 8);
		await owner.bringToFront();
		const nextSettings = await openSettings(owner, 'Emojis');
		const batch = nextSettings.locator('section[aria-labelledby="emoji-bulk-title"]');
		await batch.getByRole('radio', { name: 'Sticker', exact: true }).click();
		await batch.locator('input[multiple]').setInputFiles(images);
		await batch.locator('.emoji-bulk-bar input').first().fill('Postcards');
		await batch.getByRole('button', { name: 'Add 8 stickers' }).click();
		await batch.getByRole('status').filter({ hasText: 'Added 8 to Postcards' }).waitFor();
		await owner.keyboard.press('Escape');
		await nextSettings.waitFor({ state: 'hidden' });
		await field(owner).fill(':sticker/custom/pals_tea');
		const row = owner.locator('.suggestions [role=option]').first();
		await row.waitFor();
		assert.equal(await row.locator('.mention-label').innerText(), ':sticker/custom/pals_tea:');
		await field(owner).press('Tab');
		await field(owner).press('Enter');
		await peer.bringToFront();
		const copies = peer.locator('.sticker-player[data-motion-kind=upload]');
		await copies.nth(1).getByRole('button', { name: 'Replay with sound' }).click();
		await peer.waitForFunction(() => window.plays.length === 2);
		const [one, two] = await peer.evaluate(() => window.plays);
		assert.deepEqual(two, one);
		ok('eight downloaded WebPs upload as a pack, a duplicate shortcode resolves to its server file, and its cue matches after delivery');
	}
	assert.deepEqual(errors, []);
	await writeFile(shots + '/report.json', JSON.stringify({ checks, played, errors }, null, 2));
	console.log(JSON.stringify({ shots }));
} catch (error) {
	console.log(JSON.stringify({ shots, errors }));
	for (const [name, tab] of Object.entries({ owner, peer })) if (tab) await tab.screenshot({ path: shots + '/failure-' + name + '.png' }).catch(() => {});
	throw error;
} finally {
	await app.stop();
}
