/** Iris shows how the game ends, covered. Theo has opened the first drawing, the second still waits. */
export default async ({ page, open, world }) => {
	for (const [name, words] of [['storm', 'the last level, if you want to know'], ['tower', 'and who was up there all along']])
		await world.online.iris.say(world.rooms['game-night'], words, { type: 'file', isSpoiler: true, ...(await world.drawing('iris', 'game-night', name)) });
	await open.room('game-night');
	const covers = page.locator('.media-cover');
	await covers.nth(1).waitFor();
	await covers.first().click();
	await page.locator('.inline-image.revealed').waitFor();
	await page.mouse.move(-1, -1);
	const lines = page.locator('[data-message-id]').filter({ has: page.locator('.media-cover, .inline-image.revealed') });
	return [lines.first(), lines.nth(1)];
};
