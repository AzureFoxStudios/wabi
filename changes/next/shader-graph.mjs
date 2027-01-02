/** Our own lava lamp, filling the window: its graph and the picture beside it. Less motion is wanted here, so it stands still. */
import { readFile } from 'node:fs/promises';

export const look = { width: 1280, height: 700, margin: 14 };
export default async ({ page, open }) => {
	await open.room('general');
	const graph = await readFile(new URL('../../frontend/scripts/fixtures/shaders/lava-lamp.tres', import.meta.url));
	await page.locator('.chat-container input[type=file][hidden]:not([data-media-input])').setInputFiles({ name: 'lava-lamp.tres', mimeType: '', buffer: graph });
	await page.locator('.chat-container .staged-file__name').first().waitFor();
	await page.locator('.chat-container [contenteditable=true], .chat-container textarea').first().press('Enter');
	const card = page.locator('.chat-container .shader').last();
	await card.locator('.start').click();
	await card.getByRole('button', { name: 'Show the graph' }).click();
	const big = page.locator('.viewer .shader--big');
	await big.locator('[data-shader-stage="on"]').waitFor();
	await big.locator('[data-box]').first().waitFor();
	await page.waitForTimeout(3000);
	return big;
};
