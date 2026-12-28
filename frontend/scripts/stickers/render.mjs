/**
 * From frontend: node scripts/stickers/render.mjs [item id…]
 * WABI_BROWSER_EXECUTABLE selects a local Chromium. ffmpeg needs libwebp_anim.
 * --sheet=path.png only draws the poster poses for review.
 */
import { chromium } from 'playwright';
import { drawScene } from './parcel-pals.mjs';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const pack = JSON.parse(await readFile(new URL('../../src/lib/stickers/parcel-pals.json', import.meta.url)));
const dest = fileURLToPath(new URL('../../static/stickers/parcel-pals/', import.meta.url));
const sheet = process.argv.find(arg => arg.startsWith('--sheet='))?.slice(8);
const timeline = process.argv.find(arg => arg.startsWith('--timeline='))?.slice(11);
const size = 400;
const fps = 20;
const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });

function encode(id, frames, once, durationMs) {
	const animated = frames.length > 1;
	const cli = spawnSync('ffmpeg', [
		'-v', 'error', '-threads', '1', '-f', 'image2pipe', '-framerate', String(fps), '-i', 'pipe:0',
		'-pix_fmt', 'bgra', '-vcodec', animated ? 'libwebp_anim' : 'libwebp', '-quality', '89', '-compression_level', '4',
		// A non-seekable pipe can get two trailing bytes when ffmpeg
		// backpatches a nonzero loop count. Write the field below instead.
		'-loop', '0', '-f', 'webp', 'pipe:1'
	], { input: Buffer.concat(frames), maxBuffer: 8 * 1024 * 1024 });
	assert.equal(cli.status, 0, cli.stderr?.toString());
	const data = cli.stdout;
	assert.equal(data.toString('ascii', 8, 12), 'WEBP');
	assert.equal(data.readUInt32LE(4) + 8, data.length, 'Exact RIFF size');
	assert(data.length <= 2 * 1024 * 1024, 'Too large for a Wabi upload');
	if (animated) {
		let ms = 0, loops;
		for (let i = 12; i + 8 < data.length;) {
			const kind = data.toString('ascii', i, i + 4);
			const length = data.readUInt32LE(i + 4);
			if (kind === 'ANIM') {
				assert.equal(length, 6);
				data.writeUInt16LE(once ? 1 : 0, i + 12);
				loops = data.readUInt16LE(i + 12);
			}
			if (kind === 'ANMF') ms += data.readUIntLE(i + 20, 3);
			i += length + 8 + (length & 1);
		}
		assert.equal(ms, durationMs);
		assert.equal(loops, once ? 1 : 0);
	}
	console.log(id, frames.length, data.length);
	return writeFile(join(dest, id + '.webp'), data);
}

try {
	await mkdir(dest, { recursive: true });
	const page = await browser.newPage();
	await page.addScriptTag({ content: 'window.drawScene = ' + drawScene.toString() });
	await page.evaluate(size => {
		const c = document.createElement('canvas');
		c.width = c.height = size;
		window.frame = (id, t) => { window.drawScene(c, id, t); return c; };
	}, size);
	if (timeline) {
		const data = await page.evaluate(items => {
			const keys = items.filter(item => item.motion !== 'still');
			const canvas = document.createElement('canvas');
			canvas.width = 9 * 156;
			canvas.height = keys.length * 156;
			const ctx = canvas.getContext('2d');
			ctx.fillStyle = '#344254';
			ctx.fillRect(0, 0, canvas.width, canvas.height);
			for (const [j, item] of keys.entries()) {
				for (let i = 0; i < 9; i++) {
					ctx.drawImage(window.frame(item.id, i / 8), i * 156, j * 156, 156, 156);
				}
			}
			return canvas.toDataURL().split(',')[1];
		}, pack.items);
		await writeFile(timeline, Buffer.from(data, 'base64'));
	} else if (sheet) {
		const data = await page.evaluate(({ items, size }) => {
			const out = document.createElement('canvas');
			out.width = 4 * size;
			out.height = 2 * size;
			const ctx = out.getContext('2d');
			for (const [index, item] of items.entries()) {
				const x = index % 4 * size, y = Math.floor(index / 4) * size;
				ctx.fillStyle = index % 2 ? '#ffe8be' : '#27334b';
				ctx.fillRect(x, y, size, size);
				ctx.drawImage(window.frame(item.id, item.motion === 'once' ? 1 : .18), x, y, size, size);
			}
			return out.toDataURL().split(',')[1];
		}, { items: pack.items, size: 300 });
		await writeFile(sheet, Buffer.from(data, 'base64'));
	} else {
		for (const { id, motion, durationMs } of pack.items) {
			if (process.argv.length > 2 && !process.argv.includes(id)) continue;
			const count = motion === 'still' ? 1 : durationMs * fps / 1000;
			assert(Number.isInteger(count));
			const frames = [];
			let edges = 0;
			for (let i = 0; i < count; i++) {
				const result = await page.evaluate(({ id, t }) => {
					const canvas = window.frame(id, t);
					const w = canvas.width;
					const ctx = canvas.getContext('2d');
					const edge = [[0,0,w,1],[0,0,1,w],[w-1,0,1,w],[0,w-1,w,1]].some(box =>
						ctx.getImageData(...box).data.some((value, index) => index % 4 === 3 && value > 32));
					return { edge, data: canvas.toDataURL().split(',')[1] };
				}, { id, t: i / count });
				frames.push(Buffer.from(result.data, 'base64'));
				if (result.edge) edges++;
			}
			assert.equal(edges, 0, id + ' has clipped frames');
			if (count > 1) await encode(id + '-still', [frames[motion === 'once' ? count - 1 : Math.round(count * .18)]]);
			await encode(id, frames, motion === 'once', durationMs);
		}
	}
} finally {
	await browser.close();
}
