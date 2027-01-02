/** Water from our own examples, posted in a chat. Less motion is wanted here, so it stands still. */
import { readFile } from 'node:fs/promises';

export const look = { width: 1040, height: 620, margin: 14 };
export default async ({ page, open }) => {
	await open.room('general');
	const shader = await readFile(new URL('../../frontend/scripts/fixtures/shaders/water.gdshader', import.meta.url));
	await page.locator('.chat-container input[type=file][hidden]:not([data-media-input])').setInputFiles({ name: 'harbour-water.gdshader', mimeType: '', buffer: shader });
	await page.locator('.chat-container .staged-file__name').first().waitFor();
	await page.locator('.chat-container [contenteditable=true], .chat-container textarea').first().press('Enter');
	const card = page.locator('.chat-container .shader').last();
	await card.locator('.start').click();
	await card.getByRole('button', { name: 'Open big' }).click();
	const big = page.locator('.viewer .shader--big');
	await big.locator('[data-shader-stage="on"]').waitFor();
	await page.waitForFunction(() => document.querySelector('.shader--big canvas').width > 500);
	return big;
};
