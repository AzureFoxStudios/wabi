// An AI brings files of every kind to every place where a person can put one: a 3D model, a video, a sound, a PDF
// and a zip, into a chat, its private chat, a Gallery, a wiki page, a forum post and an announcement. People see
// each as what it is, without loading the page again. The real app against an empty server of its own, made-up
// people, and a small MCP client that signs in the way an AI app does and runs the very command it is given.
// Run from frontend, after a static build: node scripts/ai-files-browser-smoke.mjs
// WABI_SMOKE_SCREENSHOTS=<folder> keeps pictures of the screen there.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { chromium } from 'playwright';
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { AiAppClient } from './ai-app-client.mjs';
import { pictureRooms } from './picture-rooms.mjs';
import { openDmConversation } from './smoke-shell.mjs';

const rooms = await pictureRooms(chromium, 'ai-files');
const { origin, register, call, step, picture, openRoom, open, device, browser } = rooms;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

// ---- What the AI made -----------------------------------------------------------------------------
// The exporter reads its Blob through this browser class.
globalThis.FileReader ??= class { readAsArrayBuffer(blob) { void blob.arrayBuffer().then((result) => { this.result = result; this.onloadend(); }); } };
async function snowGlobe() {
	const globe = new THREE.Group();
	const part = (shape, color, [x, y, z], more = {}) => {
		const mesh = new THREE.Mesh(shape, new THREE.MeshStandardMaterial({ color, roughness: 0.7, ...more }));
		mesh.position.set(x, y, z); globe.add(mesh); return mesh;
	};
	part(new THREE.CylinderGeometry(0.74, 0.92, 0.4, 48), 0x7a3b1d, [0, 0.2, 0]);
	part(new THREE.SphereGeometry(0.95, 48, 16, 0, Math.PI * 2, Math.PI * 0.62, Math.PI * 0.38), 0xf4f8ff, [0, 1.25, 0]);
	part(new THREE.CylinderGeometry(0.885, 0.885, 0.02, 48), 0xf4f8ff, [0, 0.9, 0]);
	for (const [x, z, size] of [[-0.28, 0.05, 1], [0.34, -0.2, 0.75], [0.2, 0.42, 0.5]]) {
		part(new THREE.CylinderGeometry(0.05 * size, 0.06 * size, 0.2 * size, 12), 0x6b3f24, [x, 0.9 + 0.1 * size, z]);
		for (const [up, wide] of [[0.34, 0.32], [0.56, 0.25], [0.76, 0.17]]) part(new THREE.ConeGeometry(wide * size, 0.34 * size, 20), 0x1f8a4c, [x, 0.9 + up * size, z]);
	}
	for (let n = 0; n < 46; n++) {
		const turn = n * 2.39996, out = 0.72 * Math.sqrt(((n * 37) % 46) / 46);
		part(new THREE.SphereGeometry(0.018, 8, 6), 0xffffff, [Math.cos(turn) * out, 1.15 + ((n * 17) % 46) / 62, Math.sin(turn) * out]);
	}
	part(new THREE.SphereGeometry(1, 48, 32), 0xd8efff, [0, 1.25, 0], { transparent: true, opacity: 0.16, roughness: 0.05 });
	globe.updateMatrixWorld(true);
	return Buffer.from(await new GLTFExporter().parseAsync(globe, { binary: true }));
}
/** A tone, more than one part of an upload long: 55 seconds of it. */
function sound() {
	const rate = 48_000, frames = rate * 55, out = Buffer.alloc(44 + frames * 4);
	out.write('RIFF', 0); out.writeUInt32LE(out.length - 8, 4); out.write('WAVEfmt ', 8);
	out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(2, 22); out.writeUInt32LE(rate, 24);
	out.writeUInt32LE(rate * 4, 28); out.writeUInt16LE(4, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(frames * 4, 40);
	for (let at = 0; at < frames; at++) {
		const value = Math.round(Math.sin(at / rate * Math.PI * 2 * (330 + (at / rate) * 4)) * 9000);
		out.writeInt16LE(value, 44 + at * 4); out.writeInt16LE(value, 46 + at * 4);
	}
	return out;
}
/** A second of something that moves. */
async function film() {
	const page = await browser.newPage();
	const data = await page.evaluate(async () => {
		const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), pen = canvas.getContext('2d');
		const taken = [], recorder = new MediaRecorder(canvas.captureStream(25), { mimeType: 'video/webm' });
		recorder.ondataavailable = (event) => taken.push(event.data);
		const done = new Promise((resolve) => { recorder.onstop = resolve; });
		recorder.start();
		for (let frame = 0; frame < 30; frame++) {
			pen.fillStyle = '#16324a'; pen.fillRect(0, 0, 640, 360);
			pen.fillStyle = '#ffffff'; for (let n = 0; n < 60; n++) { pen.beginPath(); pen.arc((n * 97) % 640, (n * 53 + frame * 6) % 360, 2 + (n % 3), 0, 7); pen.fill(); }
			await new Promise((resolve) => setTimeout(resolve, 40));
		}
		recorder.stop(); await done;
		const bytes = new Uint8Array(await new Blob(taken).arrayBuffer());
		let text = ''; for (const byte of bytes) text += String.fromCharCode(byte);
		return btoa(text);
	});
	await page.close();
	return Buffer.from(data, 'base64');
}
function pdf(words) {
	const text = `BT /F1 24 Tf 72 720 Td (${words}) Tj ET`;
	const parts = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
	let out = '%PDF-1.4\n'; const places = parts.map((part, n) => { const at = out.length; out += `${n + 1} 0 obj\n${part}\nendobj\n`; return at; });
	const table = out.length;
	return Buffer.from(`${out}xref\n0 6\n0000000000 65535 f \n${places.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`);
}
/** A model as text, which an AI without a shell can give with the call. */
const PYRAMID = 'o Pyramid\nv -1 0 -1\nv 1 0 -1\nv 1 0 1\nv -1 0 1\nv 0 1.6 0\nf 1 2 3\nf 1 3 4\nf 1 5 2\nf 2 5 3\nf 3 5 4\nf 4 5 1\n';

// ---- What people see --------------------------------------------------------------------------------
/** How much of a drawing is a green like the trees and a brown like the foot, in percent. */
async function colours(page, canvas) {
	const image = (await canvas.screenshot()).toString('base64');
	return page.evaluate(async (image) => {
		const shown = new Image(); shown.src = `data:image/png;base64,${image}`; await shown.decode();
		const copy = Object.assign(document.createElement('canvas'), { width: shown.width, height: shown.height }), pen = copy.getContext('2d');
		pen.drawImage(shown, 0, 0);
		const { data } = pen.getImageData(0, 0, copy.width, copy.height);
		let green = 0, brown = 0;
		for (let at = 0; at < data.length; at += 4) {
			const [r, g, b] = [data[at], data[at + 1], data[at + 2]];
			if (g > r * 1.35 && g > b * 1.15 && g > 40) green++;
			if (r > g * 1.35 && g > b * 1.05 && r > 40) brown++;
		}
		return { green: green * 400 / data.length, brown: brown * 400 / data.length };
	}, image);
}
/** The globe is there and drawn. In a message somebody presses first: a model can be large. */
async function seesGlobe(page, inside, where, press = 'Load preview') {
	if (press) await inside.getByRole('button', { name: press, exact: true }).click();
	const canvas = inside.locator('canvas').first();
	await canvas.waitFor();
	let seen;
	for (let tries = 0; tries < 60; tries++) {
		seen = await colours(page, canvas);
		if (seen.green > 0.5 && seen.brown > 0.5) return;
		await page.waitForTimeout(250);
	}
	assert.fail(`${where}: no globe in the drawing ${JSON.stringify(seen)}`);
}
/** The file behind an address on the page, as this person's browser gets it. */
const fetched = async (page, address) => hash(Buffer.from(await page.evaluate(async (address) => {
	const response = await fetch(address);
	if (!response.ok) throw new Error(`${response.status}`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	let text = ''; for (let at = 0; at < bytes.length; at += 32_768) text += String.fromCharCode(...bytes.subarray(at, at + 32_768));
	return btoa(text);
}, address), 'base64'));

try {
	const [mira, jonas] = [await register('mira'), await register('jonas')];
	const made = {};
	for (const [name, type] of [['workshop', 'text'], ['shelf', 'gallery'], ['how-to', 'wiki'], ['ideas', 'forum'], ['news', 'announcement']]) made[name] = await rooms.room(name, type, mira, jonas);
	const proof = { 'X-Stepup-Token': (await call('/auth/stepup', 'POST', { password: rooms.password }, mira)).stepupToken };
	const invite = await call('/ai-connections/server', 'POST', { app: 'claude', origin }, mira, proof);
	for (const channelId of Object.values(made)) await call('/bot/channel-access', 'POST', { botUserId: invite.botUserId, channelId, allow: true }, mira, proof);
	const claude = new AiAppClient(invite.url), door = await (await browser.newContext()).newPage();
	await claude.allowedBy(door, 'mira', rooms.password);
	await door.context().close();

	const model = await snowGlobe(), tone = sound(), clip = await film(), sheet = pdf('Print it in white and green');
	const zip = await new JSZip().file('textures/wood.txt', 'brown').file('read me.txt', 'Scale 1:1').generateAsync({ type: 'nodebuffer' });
	assert.ok(tone.length > 8 * 1024 * 1024, 'the sound goes up in more than one part');
	const theirs = await device(jonas), page = await open(theirs);
	const message = (words) => page.locator('.message', { hasText: words }).first();
	const ask = async (content) => (await call('/messages', 'POST', { channel_id: made.workshop, content }, jonas)).id;

	await step('somebody asks in a chat, and the answer has the 3D model in it, to turn and look at', async () => {
		await openRoom(page, 'workshop');
		const answer = await claude.tool('reply_in_chat', {
			roomId: 'workshop', messageId: await ask('@claude can you make us a snow globe for the winter shelf?'),
			text: 'Here it is. Drag it to turn it.', files: [await claude.bring('snow-globe.glb', model)]
		});
		assert.ok(answer.messageId, JSON.stringify(answer));
		await message('Here it is.').getByText('snow-globe.glb').first().waitFor();
		await seesGlobe(page, message('Here it is.'), 'in the chat');
		await picture(page, 'chat-model');
	});

	await step('a video, a sound of two parts, a PDF and a zip come in one message, each as what it is', async () => {
		const files = [];
		for (const [name, bytes] of [['falling-snow.webm', clip], ['winter.wav', tone], ['print-it.pdf', sheet], ['textures.zip', zip]]) files.push(await claude.bring(name, bytes));
		const answer = await claude.tool('reply_in_chat', { roomId: 'workshop', messageId: await ask('@claude and everything around it?'), text: 'All of it.', files });
		assert.ok(answer.messageId, JSON.stringify(answer));
		const all = message('All of it.');
		await all.locator('video').waitFor();
		await all.scrollIntoViewIfNeeded();
		await page.waitForFunction(() => { const [video, audio] = [document.querySelector('.message video'), document.querySelector('.message audio')]; return video?.videoWidth === 640 && Math.round(audio?.duration) === 55; });
		for (const [what, bytes] of [['video', clip], ['audio', tone]]) assert.equal(await fetched(page, await all.locator(what).evaluate((player) => player.currentSrc)), hash(bytes), `${what}: every byte of it, in order`);
		const [player, row] = [await all.locator('audio').boundingBox(), await all.locator('.files-gallery').boundingBox()];
		assert.ok(player.width > row.width - 24, `the sound has its whole player: ${player.width} of ${row.width}`);
		const paper = all.locator('a', { hasText: 'print-it.pdf' }).first();
		assert.equal(await fetched(page, await paper.getAttribute('href')), hash(sheet));
		await all.locator('.zip-preview button').first().click();
		await all.locator('.zip-path', { hasText: 'textures/wood.txt' }).waitFor();
		await picture(page, 'chat-four-kinds');
	});

	await step('the private chat with the AI takes them too', async () => {
		const own = await open(await device(mira));
		assert.ok((await claude.tool('message_my_person', { text: 'Your globe.', files: [await claude.bring('snow-globe.glb', model)] })).messageId);
		await openDmConversation(own, `dm-${[`user-${invite.botUserId}`, `user-${mira.user.id}`].sort().join('-')}`);
		await seesGlobe(own, own.locator('.dm-conversation'), 'in the private chat');
		await picture(own, 'private-chat');
		await own.context().close();
	});

	await step('in a Gallery stand the model, the video, the PDF and a model an AI wrote as text', async () => {
		await openRoom(page, 'shelf');
		const put = async (uploadId, caption) => { const done = await claude.tool('publish_gallery_file', { roomId: 'shelf', uploadId, caption }); assert.ok(done.item, JSON.stringify(done)); };
		await put(await claude.bring('snow-globe.glb', model), 'For the winter shelf');
		await put(await claude.bring('falling-snow.webm', clip), 'How it should fall');
		await put(await claude.bring('print-it.pdf', sheet), 'Print settings');
		await put((await claude.tool('prepare_file', { fileName: 'pyramid.obj', text: PYRAMID })).uploadId, 'Four sides');
		const card = (name) => page.locator(`.works .gallery-card[aria-label="Open ${name}"]`);
		for (const name of ['snow-globe.glb', 'falling-snow.webm', 'print-it.pdf', 'pyramid.obj']) await card(name).waitFor();
		await picture(page, 'gallery');
		const refused = (await claude.tool('publish_gallery_file', { roomId: 'shelf', uploadId: await claude.bring('textures.zip', zip) })).refused;
		assert.match(refused, /A Gallery shows pictures, videos, 3D models/);
		for (const name of ['pyramid.obj', 'snow-globe.glb']) {
			await openRoom(page, 'shelf');
			await card(name).click();
			const viewer = page.locator('.models').filter({ visible: true }).last();
			await viewer.getByRole('button', { name: 'Inspect', exact: true }).and(page.locator(':enabled')).waitFor();
			assert.ok((await viewer.innerText()).includes(name), name);
			if (name === 'snow-globe.glb') await seesGlobe(page, viewer, 'opened from the Gallery', null);
		}
		await picture(page, 'gallery-model-open');
	});

	const shot = await (async () => { const [one] = await rooms.paint(1); return one; })();
	await step('a wiki page shows its picture, and its link gives the model', async () => {
		const [front, globe] = [await claude.tool('finish_file', { roomId: 'how-to', uploadId: await claude.bring('front.png', shot) }), await claude.tool('finish_file', { roomId: 'how-to', uploadId: await claude.bring('snow-globe.glb', model) })];
		assert.ok((await claude.tool('create_wiki', { roomId: 'how-to', title: 'Snow globe', body: `How to print it.\n\n${front.markdown}\n\n${globe.markdown}` })).pageId);
		await openRoom(page, 'how-to');
		// A wiki with one page opens it by itself.
		await page.getByRole('heading', { name: 'Snow globe', exact: true }).waitFor();
		const text = page.locator('.wiki-prose').first();
		await text.locator('img').evaluate((image) => image.decode());
		const link = text.getByRole('link', { name: 'snow-globe.glb' });
		await link.hover(); await link.focus();
		assert.equal(await fetched(page, await link.evaluate((one) => one.href)), hash(model));
		await picture(page, 'wiki');
	});

	await step('so does a forum post', async () => {
		const [front, globe] = [await claude.tool('finish_file', { roomId: 'ideas', uploadId: await claude.bring('front.png', shot) }), await claude.tool('finish_file', { roomId: 'ideas', uploadId: await claude.bring('snow-globe.glb', model) })];
		assert.ok((await claude.tool('create_thread', { roomId: 'ideas', title: 'A shelf of globes', body: `One for each of us?\n\n${front.markdown}\n\n${globe.markdown}` })).threadId);
		await openRoom(page, 'ideas');
		await page.getByText('A shelf of globes').first().click();
		// The pictures of a post stand below its words.
		await page.locator('.forum-files-gallery img').first().evaluate((image) => image.decode());
		const link = page.locator('.forum-article-body').getByRole('link', { name: 'snow-globe.glb' });
		await link.hover(); await link.focus();
		assert.equal(await fetched(page, await link.evaluate((one) => one.href)), hash(model));
		await picture(page, 'forum');
	});

	await step('in an announcement the model stands next to the picture', async () => {
		await call(`/server-center/announcement-ais/${made.news}`, 'PUT', { add: [invite.botUserId], remove: [] }, mira);
		await openRoom(page, 'news');
		const said = await claude.tool('post_in_chat', { roomId: 'news', text: 'The winter shelf is open.', files: [await claude.bring('front.png', shot), await claude.bring('snow-globe.glb', model)] });
		assert.ok(said.messageId, JSON.stringify(said));
		await seesGlobe(page, message('The winter shelf is open.'), 'in an announcement');
		await picture(page, 'announcement');
	});

	await step('on a phone the model fits and can be turned', async () => {
		const small = await open(await rooms.phone(jonas, 'en'));
		await openRoom(small, 'workshop');
		const there = small.locator('.message', { hasText: 'Here it is.' }).first();
		await there.scrollIntoViewIfNeeded();
		await seesGlobe(small, there, 'on a phone');
		assert.equal(await small.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'nothing runs off the side');
		await picture(small, 'phone');
		await small.context().close();
	});
	assert.deepEqual(rooms.errors, []);
} finally {
	await rooms.stop();
}
