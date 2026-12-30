// The picture command of the change notes (changes/README.md), from the command line to the file: the calendar
// of 30 December in this folder, beside the same one in the last commit, on a phone and in a theme of its own.
// The same place twice has to look the same.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PICTURE_LIMIT } from '../../scripts/changes.mjs';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const file = at('../test-results/pictures/project-calendar-aero-phone-before.webp');
rmSync(file, { force: true });
execFileSync(process.execPath, [at('../../scripts/changes.mjs'), 'picture', '--phone', '--theme', 'aero', '2026-12-30/project-calendar', '--before', 'HEAD'], { stdio: 'inherit' });

const bytes = readFileSync(file);
assert(bytes.length <= PICTURE_LIMIT, `${bytes.length} bytes`);
const browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
try {
	const page = await browser.newPage();
	const seen = await page.evaluate(async (source) => {
		const image = new Image();
		image.src = source;
		await image.decode();
		// Two phones beside each other, with 16 points of paper left, right and between them (`arrange` in camera.mjs).
		const scale = Math.min(3, 1600 / (2 * 390 + 48)), wide = image.width / scale / 2 - 24, top = 50, high = image.height / scale - top - 20;
		/** One of them at half its size on the screen: whether a letter starts half a point further left does not count. */
		const half = (x) => {
			const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(wide / 2), height: Math.round(high / 2) }), paper = canvas.getContext('2d');
			paper.imageSmoothingQuality = 'high';
			paper.drawImage(image, x * scale, top * scale, wide * scale, high * scale, 0, 0, canvas.width, canvas.height);
			return paper.getImageData(0, 0, canvas.width, canvas.height).data;
		};
		const before = half(16), after = half(32 + wide), colours = new Set();
		let apart = 0;
		for (let point = 0; point < before.length; point += 4) {
			if (Math.abs(before[point] - after[point]) + Math.abs(before[point + 1] - after[point + 1]) + Math.abs(before[point + 2] - after[point + 2]) > 90) apart++;
			colours.add(`${before[point] >> 3} ${before[point + 1] >> 3} ${before[point + 2] >> 3}`);
		}
		return { width: image.width, height: image.height, colours: colours.size, apart: (400 * apart) / before.length };
	}, `data:image/webp;base64,${bytes.toString('base64')}`);
	console.log(seen);
	assert(seen.width >= 1200 && seen.height >= 600, 'the picture is not sharp');
	assert(seen.colours > 40, 'there is next to nothing on the picture');
	assert(seen.apart < 1, `${seen.apart.toFixed(1)} % of the points differ between two pictures of the same app`);
} finally { await browser.close(); }
console.log('PASS the picture of a change');
