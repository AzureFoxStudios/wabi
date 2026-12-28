#!/usr/bin/env node
// Draws the scenery of the looks (src/styles/looks/art) from the code in scripts/look-art.
//   node scripts/render-look-art.mjs [id ...]
// Needs a Chromium with a window (Xvfb is fine). SHOWCASE_CHROME names another browser binary.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = fileURLToPath(new URL('./look-art/', import.meta.url));
const out = fileURLToPath(new URL('../src/styles/looks/art/', import.meta.url));
// Quality per picture: soft skies compress well, grain does not.
const PICTURES = { aero: 0.8, grunge: 0.5, riso: 0.72, krathong: 0.8, khaoma: 0.9, nganwat: 0.78, grit: 0.8,
	light: 0.72, dark: 0.74, blue: 0.7, forest: 0.74, ember: 0.66, sakura: 0.74, space: 0.72, spire: 0.72, matrix: 0.55, warp: 0.62, storm: 0.7, synapse: 0.6, longcat: 0.84, diamonds: 0.76, pixel: 0.7 };
const asked = process.argv.slice(2);
const ids = Object.keys(PICTURES).filter((id) => !asked.length || asked.includes(id));
const drawings = new Map(readdirSync(here).filter((name) => name.endsWith('.js')).map((name) => [name, here + name]));

const server = createServer((request, response) => {
	const name = request.url.slice(1);
	if (!name) return response.setHeader('content-type', 'text/html').end("<!doctype html><style>@font-face{font-family:Anton;src:url(/anton.woff2)}</style>");
	if (name === 'anton.woff2') return response.end(readFileSync(new URL('../node_modules/@fontsource/anton/files/anton-latin-400-normal.woff2', import.meta.url)));
	const drawing = drawings.get(name);
	if (!drawing) return response.writeHead(404).end();
	response.setHeader('content-type', 'text/javascript').end(readFileSync(drawing));
}).listen(0, '127.0.0.1');
await new Promise((done) => server.once('listening', done));
const browser = await chromium.launch({ headless: false, executablePath: process.env.SHOWCASE_CHROME, args: ['--disable-gpu'] });
try {
	const page = await browser.newPage();
	await page.goto(`http://127.0.0.1:${server.address().port}/`);
	for (const id of ids) {
		const [full, thumb, scene] = await page.evaluate(async ([name, quality]) => {
			const { draw, size = [1920, 1200], crop } = await import(`/${name}.js`);
			const canvas = Object.assign(document.createElement('canvas'), { width: size[0], height: size[1] });
			await draw(canvas.getContext('2d', { willReadFrequently: true }), ...size);
			const small = Object.assign(document.createElement('canvas'), { width: 320, height: 200 });
			const ctx = small.getContext('2d');
			ctx.imageSmoothingQuality = 'high';
			ctx.drawImage(canvas, ...(crop ?? [0, 0, ...size]), 0, 0, 320, 200);
			// The darkest and lightest tone a word can land on: slightly blurred, without the last 0.1%.
			const tones = Object.assign(document.createElement('canvas'), { width: Math.round(size[0] / 4), height: Math.round(size[1] / 4) });
			const tc = tones.getContext('2d', { willReadFrequently: true });
			tc.imageSmoothingQuality = 'high';
			tc.filter = 'blur(1px)';
			tc.drawImage(canvas, 0, 0, tones.width, tones.height);
			const data = tc.getImageData(2, 2, tones.width - 4, tones.height - 4).data, pixels = [];
			for (let i = 0; i < data.length; i += 4) pixels.push([data[i], data[i + 1], data[i + 2]]);
			const light = (p) => [0.2126, 0.7152, 0.0722].reduce((sum, w, k) => sum + w * (p[k] / 255) ** 2.2, 0);
			pixels.sort((a, b) => light(a) - light(b));
			const hex = (p) => '#' + p.map((v) => v.toString(16).padStart(2, '0')).join('');
			const scene = [pixels[Math.floor(pixels.length * 0.001)], pixels[Math.floor(pixels.length * 0.999)]].map(hex);
			return [...[canvas.toDataURL('image/webp', quality), small.toDataURL('image/webp', 0.78)].map((url) => url.split(',')[1]), scene];
		}, [id, PICTURES[id]]);
		writeFileSync(`${out}${id}.webp`, Buffer.from(full, 'base64'));
		if (id !== 'grit') writeFileSync(`${out}${id}-thumb.webp`, Buffer.from(thumb, 'base64'));
		console.log(id, `${Math.round(full.length * 0.75 / 1024)} kB, thumb ${Math.round(thumb.length * 0.75 / 1024)} kB`, id === 'grit' ? '' : `scene: ['${scene.join("', '")}']`);
	}
} finally {
	await browser.close();
	server.close();
}
